/**
 * E2E live verification — v0.7.13 PDP mode fixes.
 *
 * Covers the user's directive:
 *  1. PDP ON: account creation carries/stores NO personal data
 *     (fullName/email/phone/avatar — even when a client sneaks them in),
 *     username = owner-chosen unique identity.
 *  2. PDP OFF: anonymous accounts are prompted (consent → missing info per
 *     account type + verification settings → OTP confirmation).
 *  3. SUPER_ADMIN (app owner) exempt from every surface.
 */
const BASE = 'http://127.0.0.1:3003/api';
let pass = 0, fail = 0;

function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

async function api(path, opts = {}, token = null) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers.Cookie = `next-auth.session-token=${token}`;
  const res = await fetch(`${BASE}${path}`, { ...opts, headers });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}

function tokenFrom(res) {
  const c = res.setCookie || '';
  const m = c.match(/next-auth\.session-token=([^;]+)/);
  return m ? m[1] : null;
}

const stamp = Date.now().toString(36).slice(-6);
// Unique per run — a previous run's saved contact must never collide.
const phoneNew = '06' + String(Date.now()).slice(-8);

async function main() {
  console.log('=== 0. PDP initial state ===');
  const st0 = await api('/pdp-mode');
  console.log(`  initial enabled=${st0.data?.enabled}`);
  const initialEnabled = !!st0.data?.enabled;

  console.log('=== 1. admin login ===');
  const admin = await api('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  check('admin login', admin.status === 200 && admin.data?.user?.role === 'SUPER_ADMIN', `status=${admin.status}`);
  const adminToken = tokenFrom(admin);

  console.log('=== 2. PDP ON ===');
  const on = await api('/pdp-mode/admin', { method: 'POST', body: JSON.stringify({ enabled: true }) }, adminToken);
  check('enable PDP', on.status === 200 && on.data?.enabled === true, `status=${on.status}`);

  console.log('=== 3. CUSTOMER signup under PDP (personal fields + avatar SNEAKED in) ===');
  const custUsername = `pdp_c_${stamp}`;
  const cust = await api('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      username: custUsername,
      password: 'secret123',
      role: 'CUSTOMER',
      agreeTerms: true,
      wilaya: '16', commune: 'Bab Ezzouar',
      // sneaked personal data — must be discarded, never stored
      fullName: 'Sneaked Real Name',
      email: `sneaked_${stamp}@gmail.com`,
      phoneNumber: '0555000001',
      avatarUrl: '/api/upload/file/sneaked-avatar.png',
    }),
  });
  check('PDP customer register 201', cust.status === 201, `status=${cust.status} err=${cust.data?.error}`);
  const cu = cust.data?.user;
  check('fullName = username (not sneaked name, not "Customer")', cu?.fullName === custUsername, `fullName=${cu?.fullName}`);
  check('email NOT stored', cu?.email === null || cu?.email === undefined, `email=${cu?.email}`);
  check('phone NOT stored', cu?.phoneNumber === null || cu?.phoneNumber === undefined, `phone=${cu?.phoneNumber}`);
  check('avatar NOT stored', cu?.avatarUrl === null || cu?.avatarUrl === undefined, `avatar=${cu?.avatarUrl}`);
  check('username unique + owner-chosen', cu?.username === custUsername);
  const custToken = tokenFrom(cust);

  console.log('=== 4. AGENCY_OWNER signup under PDP (personal fields SNEAKED in) ===');
  const ownUsername = `pdp_o_${stamp}`;
  const own = await api('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      username: ownUsername,
      password: 'secret123',
      role: 'AGENCY_OWNER',
      agreeTerms: true,
      fullName: 'Owner Real Name',
      email: `owner_${stamp}@gmail.com`,
      phoneNumber: '0555000002',
      avatarUrl: '/api/upload/file/owner-avatar.png',
    }),
  });
  check('PDP agency-owner register 201', own.status === 201, `status=${own.status} err=${own.data?.error}`);
  const ou = own.data?.user;
  check('owner fullName = username', ou?.fullName === ownUsername, `fullName=${ou?.fullName}`);
  check('owner email NOT stored', ou?.email === null || ou?.email === undefined, `email=${ou?.email}`);
  check('owner phone NOT stored', ou?.phoneNumber === null || ou?.phoneNumber === undefined, `phone=${ou?.phoneNumber}`);
  check('owner avatar NOT stored', ou?.avatarUrl === null || ou?.avatarUrl === undefined, `avatar=${ou?.avatarUrl}`);

  console.log('=== 5. username uniqueness still enforced under PDP ===');
  const dup = await api('/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: custUsername, password: 'secret123', role: 'CUSTOMER', agreeTerms: true }),
  });
  check('duplicate username → 409', dup.status === 409, `status=${dup.status}`);

  console.log('=== 6. PDP OFF → re-onboarding engages ===');
  const off = await api('/pdp-mode/admin', { method: 'POST', body: JSON.stringify({ enabled: false }) }, adminToken);
  check('disable PDP (epoch set)', off.status === 200 && off.data?.disableEpoch > 0, `epoch=${off.data?.disableEpoch}`);

  const ro1 = await api('/pdp-mode/re-onboarding', {}, custToken);
  check('re-onboarding engaged for PDP customer', ro1.data?.engaged === true && ro1.data?.exempt === false);
  check('consent pending', ro1.data?.pending === true);
  check('anonymous detected', ro1.data?.anonymous === true);
  const mf = ro1.data?.missingFields || [];
  check('missingFields = fullName+email+phoneNumber',
    mf.includes('fullName') && mf.includes('email') && mf.includes('phoneNumber'), JSON.stringify(mf));
  check('requireVerify per settings (default both)',
    ro1.data?.requireVerify?.email === true && ro1.data?.requireVerify?.phone === true,
    `mode=${ro1.data?.verificationMode}`);

  console.log('=== 7. complete-profile refuses BEFORE consent ===');
  const early = await api('/pdp-mode/complete-profile', {
    method: 'POST',
    body: JSON.stringify({ fullName: 'X' }),
  }, custToken);
  check('CONSENT_REQUIRED 409', early.status === 409 && early.data?.code === 'CONSENT_REQUIRED', `status=${early.status}`);

  console.log('=== 8. consent ===');
  const cons = await api('/pdp-mode/consent', { method: 'POST' }, custToken);
  check('consent recorded', cons.status === 200 && cons.data?.success === true, `status=${cons.status}`);

  console.log('=== 9. complete-profile (name + email + phone; mode=both → OTP both) ===');
  const cp = await api('/pdp-mode/complete-profile', {
    method: 'POST',
    body: JSON.stringify({
      fullName: 'محمد أمين التجريبي',
      email: `complete_${stamp}@gmail.com`,
      phoneNumber: phoneNew,
    }),
  }, custToken);
  check('staged with OTP for both channels', cp.data?.success === true && cp.data?.requiresVerification === true,
    `staged=${JSON.stringify(cp.data?.staged)} err=${cp.data?.error}`);
  check('masked targets returned', !!cp.data?.targets?.email && !!cp.data?.targets?.phone,
    `${cp.data?.targets?.email} / ${cp.data?.targets?.phone}`);

  console.log('=== 10. contacts not saved before confirmation ===');
  const ro2 = await api('/pdp-mode/re-onboarding', {}, custToken);
  check('email still missing pre-confirm', (ro2.data?.missingFields || []).includes('email'));

  console.log('=== 11. confirm email OTP (dev bypass 12345678) ===');
  const ce = await api('/pdp-mode/complete-profile/confirm', {
    method: 'POST', body: JSON.stringify({ channel: 'email', code: '12345678' }),
  }, custToken);
  check('email confirmed+saved', ce.data?.success === true && ce.data?.user?.email === `complete_${stamp}@gmail.com`,
    `email=${ce.data?.user?.email} err=${ce.data?.error}`);
  check('emailVerified=true', ce.data?.user?.emailVerified === true);
  check('done=false (phone still pending)', ce.data?.done === false);

  console.log('=== 12. confirm phone OTP (dev bypass 123456) ===');
  const cph = await api('/pdp-mode/complete-profile/confirm', {
    method: 'POST', body: JSON.stringify({ channel: 'phone', code: '123456' }),
  }, custToken);
  check('phone confirmed+saved', cph.data?.success === true && cph.data?.user?.phoneNumber === phoneNew,
    `phone=${cph.data?.user?.phoneNumber} err=${cph.data?.error}`);
  check('flow done', cph.data?.done === true);

  console.log('=== 13. final state — missingFields empty ===');
  const ro3 = await api('/pdp-mode/re-onboarding', {}, custToken);
  check('missingFields cleared', (ro3.data?.missingFields || []).length === 0, JSON.stringify(ro3.data?.missingFields));
  check('real name saved', ro3.data?.user?.fullName === 'محمد أمين التجريبي', `fullName=${ro3.data?.user?.fullName}`);
  check('consent no longer pending', ro3.data?.pending === false);

  console.log('=== 14. wrong OTP rejected (owner: consent → complete → bad code) ===');
  const ownerToken = tokenFrom(own);
  // The owner never consented yet — complete-profile must refuse first.
  const cpNoConsent = await api('/pdp-mode/complete-profile', {
    method: 'POST',
    body: JSON.stringify({ fullName: 'Owner Filled', email: `owner2_${stamp}@gmail.com` }),
  }, ownerToken);
  check('owner completion refused before consent', cpNoConsent.status === 409 && cpNoConsent.data?.code === 'CONSENT_REQUIRED',
    `status=${cpNoConsent.status}`);
  const ownerCons = await api('/pdp-mode/consent', { method: 'POST' }, ownerToken);
  check('owner consent recorded', ownerCons.data?.success === true);
  const cp2 = await api('/pdp-mode/complete-profile', {
    method: 'POST',
    body: JSON.stringify({ fullName: 'Owner Filled', email: `owner2_${stamp}@gmail.com` }),
  }, ownerToken);
  check('owner staged email OTP', cp2.data?.success === true && cp2.data?.staged?.email === true, `err=${cp2.data?.error}`);
  const bad = await api('/pdp-mode/complete-profile/confirm', {
    method: 'POST', body: JSON.stringify({ channel: 'email', code: '00000000' }),
  }, ownerToken);
  check('wrong code → INVALID_CODE', bad.status === 400 && bad.data?.error === 'INVALID_CODE', `status=${bad.status} err=${bad.data?.error}`);

  console.log('=== 15. SUPER_ADMIN exemption ===');
  const admRo = await api('/pdp-mode/re-onboarding', {}, adminToken);
  check('admin exempt flag', admRo.data?.exempt === true && admRo.data?.engaged === false, JSON.stringify({ exempt: admRo.data?.exempt }));
  check('admin missingFields empty', (admRo.data?.missingFields || []).length === 0);
  const admCons = await api('/pdp-mode/consent', { method: 'POST' }, adminToken);
  check('admin consent = no-op exempt', admCons.data?.exempt === true && admCons.data?.success === true);
  const admCp = await api('/pdp-mode/complete-profile', {
    method: 'POST', body: JSON.stringify({ fullName: 'Admin Name' }),
  }, adminToken);
  check('admin complete-profile → 403 ADMIN_EXEMPT', admCp.status === 403 && admCp.data?.code === 'ADMIN_EXEMPT', `status=${admCp.status}`);

  console.log('=== 16. mode re-enabled → flow pauses (no data collected under PDP) ===');
  await api('/pdp-mode/admin', { method: 'POST', body: JSON.stringify({ enabled: true }) }, adminToken);
  const cp3 = await api('/pdp-mode/complete-profile', {
    method: 'POST', body: JSON.stringify({ fullName: 'X Y' }),
  }, ownerToken);
  check('PDP_MODE_ACTIVE 409', cp3.status === 409 && cp3.data?.code === 'PDP_MODE_ACTIVE', `status=${cp3.status}`);
  const ro4 = await api('/pdp-mode/re-onboarding', {}, ownerToken);
  check('engaged=false while mode active', ro4.data?.engaged === false && (ro4.data?.missingFields || []).length === 0);

  console.log('=== 17. restore mode + re-engage for remaining owner flow ===');
  await api('/pdp-mode/admin', { method: 'POST', body: JSON.stringify({ enabled: false }) }, adminToken);
  // A NEW disable = a NEW consent epoch → the owner owes consent again (the
  // designed re-onboarding semantics for every disable cycle).
  const ownerReConsent = await api('/pdp-mode/consent', { method: 'POST' }, ownerToken);
  check('owner re-consent for the new epoch', ownerReConsent.data?.success === true);
  const ro5 = await api('/pdp-mode/re-onboarding', {}, ownerToken);
  check('owner still owes email (staged-but-unconfirmed)', (ro5.data?.missingFields || []).includes('email'),
    JSON.stringify(ro5.data?.missingFields));
  // The staged code's resend cooldown (60s) may block an immediate re-issue;
  // wait out retryAfterSeconds then re-issue once (invalidates the old row).
  let cp4 = await api('/pdp-mode/complete-profile', {
    method: 'POST', body: JSON.stringify({ email: `owner2_${stamp}@gmail.com` }),
  }, ownerToken);
  if (!cp4.data?.success && cp4.data?.retryAfterSeconds) {
    await new Promise((r) => setTimeout(r, (cp4.data.retryAfterSeconds + 1) * 1000));
    cp4 = await api('/pdp-mode/complete-profile', {
      method: 'POST', body: JSON.stringify({ email: `owner2_${stamp}@gmail.com` }),
    }, ownerToken);
  }
  if (!cp4.data?.success) {
    check('owner re-issue after cooldown', false, `err=${cp4.data?.error} retryAfter=${cp4.data?.retryAfterSeconds}`);
  } else {
    const ok2 = await api('/pdp-mode/complete-profile/confirm', {
      method: 'POST', body: JSON.stringify({ channel: 'email', code: '12345678' }),
    }, ownerToken);
    check('owner email confirmed + done', ok2.data?.success === true && ok2.data?.done === true, `err=${ok2.data?.error}`);
  }

  console.log('=== 18. restore initial PDP state ===');
  const rst = await api('/pdp-mode/admin', { method: 'POST', body: JSON.stringify({ enabled: initialEnabled }) }, adminToken);
  check('initial state restored', rst.data?.enabled === initialEnabled, `enabled=${rst.data?.enabled}`);

  console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
}


main().catch((e) => { console.error('E2E crashed:', e); process.exit(1); });
