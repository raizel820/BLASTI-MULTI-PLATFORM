/**
 * category-content — per-category landing page definitions (0.6.148).
 * ─────────────────────────────────────────────────────────────────────────────
 * One entry per public category landing page (#/category/<slug>). Everything
 * the CategoryLanding component renders comes from here: name, accent colors
 * (STATIC Tailwind class strings — never interpolate class fragments), the
 * trilingual fun copy (hero, scenario chapters, benefits, steps, fun fact,
 * quote).
 *
 * 0.6.153 — `scenario` tells ONE DAY in the life of a typical Algerian
 * customer: three chapters, each pairing the everyday problem (issue scene)
 * with how BLASTI solves it (fix scene), every scene with its own animated
 * illustration under public/landing/scenarios/.
 *
 * Slugs map onto the AgencyCategory dictionary:
 *   doctors → DOCTOR    clinics → CLINIC    lawyers → LAW_FIRM
 *   barbers → BARBER    banks  → BANK (legacy free-text category, backfilled
 *                               into the dictionary by the admin Categories
 *                               Manager — kept as a public landing page).
 *
 * Copy rules: playful but concrete, "pain → relief" pairs, no jargon, and
 * always the same idea in ar/fr/en (Arabic is the primary audience).
 */

import {
  Stethoscope,
  Hospital,
  Scale,
  Scissors,
  Landmark,
  type LucideIcon,
} from 'lucide-react';

export type LandingLanguage = 'ar' | 'fr' | 'en';
type L = Record<LandingLanguage, string>;

export interface CategoryAccent {
  /** Gradient pair for the hero icon + primary CTA. */
  gradient: string;
  gradientSoft: string;
  softBg: string;
  text: string;
  ring: string;
  shadow: string;
  border: string;
  chipBg: string;
}

/**
 * 0.6.153 — one chapter of the landing "scenario": a real everyday moment
 * (issue) and the same moment with BLASTI (fix), each with its scene
 * illustration (1152×864 PNG under public/landing/scenarios/).
 */
export interface CategoryScenarioChapter {
  /** 1-based chapter number (rendered as the big numbered badge). */
  chapter: number;
  /** The everyday problem, trilingual. */
  issueTitle: L;
  issueText: L;
  /** How BLASTI solves it, trilingual. */
  fixTitle: L;
  fixText: L;
  /** Scene images: the "before" and the "with BLASTI" moments. */
  issueImage: string;
  fixImage: string;
}

export interface CategoryLandingDef {
  slug: string;
  dictionarySlug: string;
  emoji: string;
  icon: LucideIcon;
  /**
   * 0.6.149 — dedicated illustration for the hero (public/landing/*.png).
   * Flat-vector scene of the category benefiting from BLASTI, drawn in the
   * brand's emerald/teal palette. Rendered with a float animation in the
   * hero's image card (see CategoryLanding).
   */
  image: string;
  /** Plural category name (menus, dropdown, chips). */
  name: L;
  /** Short tagline under the name in menus. */
  menuHint: L;
  /** The business being addressed ("Your clinic", "مكتبك"…). */
  entityName: L;
  accent: CategoryAccent;
  heroTitle: L;
  heroSubtitle: L;
  pains: Array<{ title: L; text: L }>;
  /**
   * 0.6.153 — the scenario section (the heart of the page): three chapters
   * of issue→fix scenes with animated illustrations. Optional: when absent
   * or empty the landing falls back to the classic pains cards.
   */
  scenario?: CategoryScenarioChapter[];
  benefits: Array<{ title: L; text: L }>;
  steps: Array<{ title: L; text: L }>;
  funFact: L;
  quote: { text: L; author: L };
}

/** Path helper for the scenario illustrations (public/landing/scenarios/). */
function scenarioImg(slug: string, chapter: number, kind: 'issue' | 'fix'): string {
  return `/landing/scenarios/${slug}-${chapter}-${kind}.png`;
}

// ─── Doctors ─────────────────────────────────────────────────────────────────

const DOCTORS: CategoryLandingDef = {
  slug: 'doctors',
  dictionarySlug: 'DOCTOR',
  emoji: '🩺',
  icon: Stethoscope,
  image: '/landing/category-doctors.png',
  name: { ar: 'الأطباء', fr: 'Médecins', en: 'Doctors' },
  menuHint: { ar: 'عيادة بلا طوابير', fr: 'Un cabinet sans file', en: 'A waiting room without the wait' },
  entityName: { ar: 'عيادتك', fr: 'Votre cabinet', en: 'Your practice' },
  accent: {
    gradient: 'from-emerald-500 to-teal-600',
    gradientSoft: 'from-emerald-400/20 to-teal-500/10',
    softBg: 'bg-emerald-50 dark:bg-emerald-950/40',
    text: 'text-emerald-600 dark:text-emerald-400',
    ring: 'ring-emerald-500/30',
    shadow: 'shadow-emerald-500/30',
    border: 'border-emerald-200/70 dark:border-emerald-800/40',
    chipBg: 'bg-emerald-100 dark:bg-emerald-900/40',
  },
  heroTitle: {
    ar: 'دورك أنت… وليس صباحك كله',
    fr: 'Votre tour… pas toute votre matinée',
    en: 'Your turn… not your whole morning',
  },
  heroSubtitle: {
    ar: 'مع بلاصتي يأخذ المريض تذكرة افتراضية من بيته، فيتفرّغ الانتظار للاسترخاء بدل الكراسي — ويحضر الجميع في توقيتهم بالضبط.',
    fr: 'Avec BLASTI, le patient prend un ticket virtuel depuis chez lui : la salle d\u2019attente se vide et chacun arrive pile à son tour.',
    en: 'With BLASTI, patients take a virtual ticket from home — the waiting room empties out and everyone shows up right on time.',
  },
  pains: [
    {
      title: { ar: 'طابور السادسة صباحاً', fr: 'La file de 6 h du matin', en: 'The 6 AM line' },
      text: {
        ar: 'مرضاك يصطفّون على الباب قبل أن يصحو الشمس. مع بلاصتي يحجزون دورهم من الفراش — والطابور يبدأ على شاشة الهاتف لا على السلم.',
        fr: 'Vos patients font la queue avant même le lever du soleil. Avec BLASTI, ils réservent depuis leur lit — la file vit sur l\u2019écran, pas dans l\u2019escalier.',
        en: 'Patients camp at your door before the sun wakes up. With BLASTI they claim their spot from bed — the line lives on a screen, not on the stairs.',
      },
    },
    {
      title: { ar: '«كم قبلي؟»', fr: '« Combien avant moi ? »', en: '“How many before me?”' },
      text: {
        ar: 'السؤال الذي يفتت انتباهك كل دقيقتين. بلاصتي يجيب بدلاً عنك: عدد الحاضرين والوقت المتوقع يتحدّثان مباشرة على هاتف كل مريض.',
        fr: 'La question qui hache votre consultation toutes les deux minutes. BLASTI y répond à votre place : position et estimation en direct sur le téléphone du patient.',
        en: 'The question that fragments every consultation. BLASTI answers it for you — live position and estimated time, straight to each patient\u2019s phone.',
      },
    },
    {
      title: { ar: 'مريض دخل وأنت مع مريض آخر', fr: 'Un patient entre pendant une consultation', en: 'Walk-ins colliding mid-consultation' },
      text: {
        ar: 'لا مزيد من الاصطدامات في العتبة. الزائر الجديد يأخذ تذكرة، يظهر في الترتيب فوراً، ويُستدعى بنقرة واحدة عندما تحين ساعته.',
        fr: 'Fini les collisions au seuil du cabinet. Le nouveau venu prend un ticket, apparaît aussitôt dans la file, et l\u2019appel se fait d\u2019un clic quand son tour arrive.',
        en: 'No more doorway pile-ups. A walk-in grabs a ticket, lands in the queue instantly, and gets called with one tap when it\u2019s their turn.',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'تذاكر افتراضية من البيت', fr: 'Tickets virtuels depuis la maison', en: 'Virtual tickets from home' },
      text: { ar: 'المريض يدخل الطابور وهو ما زال يتناول القهوة — ويصل قبل دوره بقليل.', fr: 'Le patient rejoint la file en sirotant son café — et arrive juste avant son tour.', en: 'Patients join the queue mid-coffee and arrive just before their turn.' },
    },
    {
      title: { ar: 'وقت متوقع حقيقي', fr: 'Une vraie estimation d\u2019attente', en: 'A real waiting estimate' },
      text: { ar: 'محرك بلاصتي يحسب الانتظار من إيقاع عيادتك الفعلي، لا من التمني.', fr: 'Le moteur BLASTI calcule l\u2019attente selon le rythme réel de votre cabinet.', en: 'The ETA engine learns your practice\u2019s real pace instead of guessing.' },
    },
    {
      title: { ar: 'استدعاء بنقرة واحدة', fr: 'Appel en un clic', en: 'One-tap calling' },
      text: { ar: 'من الكونسول: استدعاء، تخطي، إعادة استدعاء — والتذكرة تتحدّث عند الجميع فوراً.', fr: 'Depuis la console : appeler, passer, rappeler — chaque ticket se met à jour partout instantanément.', en: 'Call, skip, recall from the console — every ticket updates everywhere instantly.' },
    },
    {
      title: { ar: 'تنبيه الدور بالاسم والكاونتر', fr: 'Alerte de tour nominative', en: 'Named turn alerts' },
      text: { ar: 'إشعار واضح يخبر المريض أن دوره جاء — انتهى «كنت خارجاً للحظة».', fr: 'Une notification claire annonce le tour — fini le « j\u2019étais juste sorti ».', en: 'A clear notification announces the turn — no more “I just stepped out.”' },
    },
    {
      title: { ar: 'مصطلحات طبية جاهزة', fr: 'Vocabulaire médical intégré', en: 'Medical vocabulary built-in' },
      text: { ar: 'الواجهة تخاطب «المريض» لا «العميل» — في كل شاشة وكل لغة.', fr: 'L\u2019interface dit « patient », pas « client » — sur chaque écran et dans chaque langue.', en: 'The UI says “patient”, not “customer” — on every screen, in every language.' },
    },
    {
      title: { ar: 'تقارير تشرح يومك', fr: 'Des rapports qui racontent vos journées', en: 'Reports that explain your day' },
      text: { ar: 'ذروة الحضور، متوسط الاستشارة، الحالات الملغاة — أرقام تقرأها في دقيقة.', fr: 'Pic d\u2019affluence, durée moyenne, annulations — des chiffres lisibles en une minute.', en: 'Rush hours, average consultation time, no-shows — numbers you read in a minute.' },
    },
  ],
  steps: [
    {
      title: { ar: 'جهّز عيادتك', fr: 'Configurez votre cabinet', en: 'Set up your practice' },
      text: { ar: 'أنشئ حساب العيادة، أضف الكاونترات والخدمات — في أقل من عشر دقائق.', fr: 'Créez le compte, ajoutez guichets et services — en moins de dix minutes.', en: 'Create the account, add counters and services — under ten minutes.' },
    },
    {
      title: { ar: 'المرضى يأخذون دورهم', fr: 'Les patients prennent leur tour', en: 'Patients take their ticket' },
      text: { ar: 'من التطبيق، من رمز QR عند الباب، أو من الكشك — الطابور نفسه من كل الجهات.', fr: 'Via l\u2019appli, un QR à la porte ou la borne — une seule file, tous les canaux.', en: 'From the app, a door QR, or the kiosk — one queue, every channel.' },
    },
    {
      title: { ar: 'استدعِ واسترح', fr: 'Appelez et respirez', en: 'Call and breathe' },
      text: { ar: 'نقرة واحدة تستدعي التذكرة التالية؛ الجميع يظهر في توقيته والقاعة تتنفس.', fr: 'Un clic appelle le ticket suivant ; tout le monde arrive à l\u2019heure et la salle respire.', en: 'One tap calls the next ticket; everyone shows up on time and the room breathes.' },
    },
  ],
  funFact: {
    ar: 'الدراسات تقول إن المريض ينتظر في المتوسط 62 دقيقة من أجل استشارة تستغرق 7 دقائق. بلاصتي لا يمارس الطب، لكنه يعيد للناس 55 دقيقة من حياتهم.',
    fr: 'Les études le disent : 62 minutes d\u2019attente pour 7 minutes de consultation en moyenne. BLASTI ne soigne pas, mais rend 55 minutes aux gens.',
    en: 'Studies say the average patient waits 62 minutes for a 7-minute consultation. BLASTI doesn\u2019t practice medicine, but it hands people 55 minutes of their life back.',
  },
  quote: {
    text: { ar: 'قاعة الانتظار صارت أخفض من صوت هاتفي أخيراً.', fr: 'Ma salle d\u2019attente est enfin plus silencieuse que mon téléphone.', en: 'My waiting room is finally quieter than my phone.' },
    author: { ar: 'طبيب عام — الجزائر العاصمة', fr: 'Médecin généraliste — Alger', en: 'General practitioner — Algiers' },
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: { ar: 'طابور الفجر على الدرج', fr: 'La file de l\u2019aube sur les marches', en: 'The dawn line on the stairs' },
      issueText: {
        ar: 'السادسة صباحاً والشمس ما زالت نائمة، لكن السلم أمام العيادة ممتلئ منذ وقت مبكر: مرضى بالأغطية، فناجين قهوة، وسباق صامت على الباب قبل أن يُفتح.',
        fr: '6 h du matin, le soleil dort encore, mais l\u2019escalier du cabinet est déjà plein : patients sous couvertures, cafés refroidis et course silencieuse vers la porte.',
        en: '6 AM, the sun is still asleep, but the clinic stairs are already full: patients in blankets, cold coffee cups, and a silent race for the door.',
      },
      fixTitle: { ar: 'التذكرة من تحت الغطاء', fr: 'Le ticket depuis sous la couverture', en: 'A ticket from under the blanket' },
      fixText: {
        ar: 'بلال لم يلمس حذاءه بعد: من فراشه، بضغطة واحدة، يأخذ تذكرة افتراضية ويظهر رقمه على شاشة هاتفه — والسلم ينام هادئاً.',
        fr: 'Bilal n\u2019a pas encore touché ses chaussures : depuis son lit, un clic lui prend un ticket virtuel et affiche sa position sur l\u2019écran — et l\u2019escalier dort tranquille.',
        en: 'Bilal hasn\u2019t touched his shoes yet: from his bed, one tap takes a virtual ticket and shows his spot on screen — the stairs sleep in peace.',
      },
      issueImage: scenarioImg('doctors', 1, 'issue'),
      fixImage: scenarioImg('doctors', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: { ar: 'قاعة بلا كرسي فارغ', fr: 'Une salle sans une seule chaise libre', en: 'A room with no free chair' },
      issueText: {
        ar: 'كل كرسي محجوز وواقفون على الحائط، والسؤال نفسه يقاطع كل دقيقتين: «كم قبلي؟» — والأرقام الورقية ليست جواباً.',
        fr: 'Chaque chaise est prise, des gens appuyés au mur, et la même question toutes les deux minutes : « Combien avant moi ? » — le papier ne répond pas.',
        en: 'Every chair taken, folks leaning on the wall, and the same question every two minutes: “How many before me?” — paper tickets don\u2019t answer.',
      },
      fixTitle: { ar: 'الطابور حيّ في مطبخه', fr: 'La file en direct dans sa cuisine', en: 'The queue, live, in his kitchen' },
      fixText: {
        ar: 'عبد القادر يشرب قهوته في بيته ويرى العدد المتبقي قبله يتحدّث مباشرة. يخرج في الدقيقة المناسبة — فيصل كأن العيادة كانت تنتظره هو.',
        fr: 'Abdelkader sirote son café chez lui, l\u2019œil sur sa position qui avance en direct. Il sort à la bonne minute — il arrive comme si le cabinet l\u2019attendait, lui.',
        en: 'Abdelkader sips his coffee at home, watching his spot move up live. He leaves at just the right minute — like the clinic was waiting for him.',
      },
      issueImage: scenarioImg('doctors', 2, 'issue'),
      fixImage: scenarioImg('doctors', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: { ar: '«ضاع دوري؟!» — ركض إلى الباب', fr: '« Mon tour est passé ?! » — sprint vers la porte', en: '“Did I lose my turn?!” — a sprint to the door' },
      issueText: {
        ar: 'خرج لحظة ليشرب ماءً، فسمع اسمه من بعيد: يركض، يتصادم مع الاستقبال، والموظفة تحاول تهدئته — «دورك… ربما ما زال قائماً».',
        fr: 'Il sort une seconde chercher de l\u2019eau et entend son nom au loin : sprint, collision à l\u2019accueil, et la réceptionniste qui tente de le calmer — « peut-être… ».',
        en: 'He steps out for a bottle of water and hears his name from afar: sprint, doorway collision, and a receptionist trying to calm him — “maybe it\u2019s still…”.',
      },
      fixTitle: { ar: 'إشعار واحد يكفي', fr: 'Une notification suffit', en: 'One notification is enough' },
      fixText: {
        ar: 'هاتفه يرن بوضوح: 🔔 «دورك الآن — الكاونتر 2». يمشي بهدوء، يفتح الباب، ويجلس أمام الطبيب بينما الآخرون ما زالوا يترقبون من بعيد.',
        fr: 'Son téléphone sonne clairement : 🔔 « C\u2019est votre tour — guichet 2 ». Il entre calmement et s\u2019assoit devant le médecin pendant que les autres guettent encore.',
        en: 'His phone chimes clearly: 🔔 “Your turn now — counter 2.” He walks in calmly and sits with the doctor while the others keep watching from afar.',
      },
      issueImage: scenarioImg('doctors', 3, 'issue'),
      fixImage: scenarioImg('doctors', 3, 'fix'),
    },
  ],
};

// ─── Clinics ─────────────────────────────────────────────────────────────────

const CLINICS: CategoryLandingDef = {
  slug: 'clinics',
  dictionarySlug: 'CLINIC',
  emoji: '🏥',
  icon: Hospital,
  image: '/landing/category-clinics.png',
  name: { ar: 'العيادات والمختبرات', fr: 'Cliniques', en: 'Clinics' },
  menuHint: { ar: 'طابور لكل قسم', fr: 'Une file par service', en: 'One queue per department' },
  entityName: { ar: 'مركزك الطبي', fr: 'Votre centre', en: 'Your center' },
  accent: {
    gradient: 'from-teal-500 to-cyan-600',
    gradientSoft: 'from-teal-400/20 to-cyan-500/10',
    softBg: 'bg-teal-50 dark:bg-teal-950/40',
    text: 'text-teal-600 dark:text-teal-400',
    ring: 'ring-teal-500/30',
    shadow: 'shadow-teal-500/30',
    border: 'border-teal-200/70 dark:border-teal-800/40',
    chipBg: 'bg-teal-100 dark:bg-teal-900/40',
  },
  heroTitle: {
    ar: 'كل قسم له طابور… والجميع في تطبيق واحد',
    fr: 'Chaque service a sa file… dans une seule application',
    en: 'Every department gets a queue… in one app',
  },
  heroSubtitle: {
    ar: 'تحاليل، أشعة، استشارة، تلقيح — بلاصتي يدير طوابير أقسامك المختلفة في آن واحد، ويوجّه كل زائر إلى الشاشة والكاونتر الصحيحين.',
    fr: 'Analyses, imagerie, consultation, vaccination — BLASTI gère les files de tous vos services en parallèle et oriente chaque visiteur vers le bon guichet.',
    en: 'Lab, imaging, consultation, vaccination — BLASTI runs parallel queues for every department and steers each visitor to the right counter.',
  },
  pains: [
    {
      title: { ar: 'حرب الأقسام عند الاستقبال', fr: 'La guerre des services à l\u2019accueil', en: 'The department scramble at reception' },
      text: {
        ar: '«تحاليل؟ شمال. أشعة؟ طابق ثانٍ. استشارة؟ انتظر هنا.» مع بلاصتي يتقسّم الزوار تلقائياً على طوابير الأقسام، والاستقبال يتنفس.',
        fr: '« Analyses ? à gauche. Imagerie ? au 2ᵉ. Consultation ? attendez ici. » Avec BLASTI, chaque visiteur rejoint automatiquement la file de son service.',
        en: '“Labs? Left. Imaging? Upstairs. Consultation? Wait here.” With BLASTI every visitor self-routes into their department\u2019s queue.',
      },
    },
    {
      title: { ar: 'ورق التذاكر الطائر', fr: 'Le papier qui s\u2019envole', en: 'The flying paper tickets' },
      text: {
        ar: 'تذاكر ورقية تُفقد، تتبدل، وتُمزق. بلاصتي يحفظ كل تذكرة رقمياً — وتنبيه الدور يصل إلى جيب صاحبها.',
        fr: 'Des tickets papier qui se perdent et se froissent. BLASTI garde chaque ticket en numérique — l\u2019alerte arrive dans la poche.',
        en: 'Paper tickets get lost, swapped and shredded. BLASTI keeps every ticket digital — the turn alert lands in its owner\u2019s pocket.',
      },
    },
    {
      title: { ar: '«هل الزحام الآن؟»', fr: '« C\u2019est bondé là ? »', en: '“Is it crowded right now?”' },
      text: {
        ar: 'المكالمات التي تستنزف استقبالك. اجعل التطبيق يجيب: الحالة الحية لكل قسم ظاهرة للزائر قبل أن يخرج من البيت.',
        fr: 'Les appels qui épuisent votre accueil. Laissez l\u2019appli répondre : l\u2019état en direct de chaque service est visible avant même de sortir.',
        en: 'The calls that drain your front desk. Let the app answer: live status for every department, visible before visitors leave home.',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'طوابير متوازية بلا فوضى', fr: 'Files parallèles sans chaos', en: 'Parallel queues without chaos' },
      text: { ar: 'طابور مستقل لكل خدمة، وموظف يخدم عدة طوابير من نفس الشاشة.', fr: 'Une file par service, et un agent peut servir plusieurs files depuis le même écran.', en: 'One queue per service, and one staff screen can serve several at once.' },
    },
    {
      title: { ar: 'كشك تذاكر عند الباب', fr: 'Borne à tickets à l\u2019entrée', en: 'Kiosk ticketing at the door' },
      text: { ar: 'الزوار دون تطبيق يأخذون تذكرتهم من الكشك في ثوانٍ — يطبع ويصطف.', fr: 'Les visiteurs sans appli prennent un ticket en quelques secondes — impression et file.', en: 'Walk-ins without the app get a printed ticket in seconds.' },
    },
    {
      title: { ar: 'شاشة عرض للقاعة', fr: 'Écran d\u2019affichage en salle', en: 'Hall display screen' },
      text: { ar: 'لوحة TV تعرض التذاكر المستدعاة بالاسم والقسم — الجميع يرى حتى من بعيد.', fr: 'Un écran TV affiche les appels avec nom et service — visible de loin.', en: 'A TV board shows called tickets with name and department — visible from across the hall.' },
    },
    {
      title: { ar: 'حجوزات مسبقة بوقت محدد', fr: 'Réservations à créneau fixe', en: 'Pinned-time reservations' },
      text: { ar: 'المريض يختار يوماً وساعة — ويصل كأنه في موعد طبيب أسنان، لا في مهرجان.', fr: 'Le patient choisit jour et heure — il arrive comme à un rendez-vous, pas à une kermesse.', en: 'Patients pick a day and time — they arrive like an appointment, not a crowd.' },
    },
    {
      title: { ar: 'صلاحيات لكل موظف', fr: 'Des droits par agent', en: 'Per-staff permissions' },
      text: { ar: 'استقبال، مختبر، إدارة — كل واحد يرى ما يحتاجه فقط.', fr: 'Accueil, labo, direction — chacun ne voit que ce dont il a besoin.', en: 'Reception, lab, management — everyone sees exactly what they need.' },
    },
    {
      title: { ar: 'إحصاءات لكل قسم', fr: 'Des stats par service', en: 'Per-department statistics' },
      text: { ar: 'أي قسم يخنق اليوم؟ متوسط الانتظار في التحاليل؟ الأرقام جاهزة.', fr: 'Quel service sature aujourd\u2019hui ? Attente moyenne au labo ? Les chiffres sont prêts.', en: 'Which department is choking today? Average lab wait? The numbers are ready.' },
    },
  ],
  steps: [
    {
      title: { ar: 'ارسم خريطة مركزك', fr: 'Cartographiez votre centre', en: 'Map your center' },
      text: { ar: 'أقسام، كاونترات، خدمات — تُدخلها مرة واحدة وتبقى.', fr: 'Services, guichets, prestations — saisis une fois, c\u2019est enregistré.', en: 'Departments, counters, services — entered once, saved for good.' },
    },
    {
      title: { ar: 'وزّع نقاط الالتقاط', fr: 'Placez les points d\u2019entrée', en: 'Place your entry points' },
      text: { ar: 'رمز QR عند كل قسم، كشك عند المدخل، وتطبيق للمخططين.', fr: 'Un QR par service, une borne à l\u2019entrée, l\u2019appli pour ceux qui planifient.', en: 'A QR per department, a kiosk at the entrance, the app for planners.' },
    },
    {
      title: { ar: 'دع الشاشات تعمل', fr: 'Laissez les écrans travailler', en: 'Let the screens work' },
      text: { ar: 'الاستدعاء، التوجيه، العرض — بلاصتي ينسّق الجميع وأنت تخدم الناس.', fr: 'Appels, orientation, affichage — BLASTI orchestre, vous soignez.', en: 'Calling, routing, display — BLASTI orchestrates while you care for people.' },
    },
  ],
  funFact: {
    ar: 'في المركز المتوسط، يمرّ الزائر الواحد بـ 2.4 قسم في زيارة واحدة. طابور ورقي واحد لا يستطيع ذلك — بلاصتي يديرها كلها بذاكرة واحدة.',
    fr: 'Dans un centre moyen, un visiteur traverse 2,4 services par visite. Une file papier ne sait pas faire ça — BLASTI les orchestre d\u2019une seule mémoire.',
    en: 'In an average center, one visitor crosses 2.4 departments per visit. A paper queue can\u2019t keep up — BLASTI orchestrates them all with one memory.',
  },
  quote: {
    text: { ar: 'الاستقبال صار يبتسم. هذا مؤشر أداء جديد عندنا.', fr: 'L\u2019accueil sourit maintenant. C\u2019est notre nouvel indicateur de performance.', en: 'The front desk smiles now. That\u2019s our new performance indicator.' },
    author: { ar: 'مديرة عيادة متعددة الخدمات — وهران', fr: 'Directrice de clinique pluridisciplinaire — Oran', en: 'Manager, multi-service clinic — Oran' },
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: { ar: 'ثلاثة ممرات ووجه تائه', fr: 'Trois couloirs, un visiteur perdu', en: 'Three corridors, one lost visitor' },
      issueText: {
        ar: '«أين التحاليل؟ الأشعة فوق أم تحت؟» الزائر يدور رأسه بين ثلاثة ممرات عند الاستقبال، والطابور يطول خلفه بينما يتلقى التوجيهات.',
        fr: '« Le labo, c\u2019est où ? L\u2019imagerie en haut ou en bas ? » Le visiteur pivote la tête entre trois couloirs, et la file s\u2019allonge derrière lui.',
        en: '“Where\u2019s the lab? Imaging up or down?” The visitor\u2019s head spins between three corridors while the queue grows behind him.',
      },
      fixTitle: { ar: 'التطبيق يوجّهه بدل الاستقبال', fr: 'L\u2019appli l\u2019oriente à la place de l\u2019accueil', en: 'The app routes him, not the receptionist' },
      fixText: {
        ar: 'يختار «تحاليل» في التطبيق، فيفتح له طابور المختبر مباشرة مع إشارة واضحة إلى القسم الصحيح — لا أسئلة عند الاستقبال، ولا ممر خاطئ.',
        fr: 'Il choisit « analyses » dans l\u2019appli : la file du labo s\u2019ouvre aussitôt, flèche vers le bon service — ni question, ni couloir raté.',
        en: 'He taps “Lab tests” in the app: the lab queue opens instantly, arrow pointing to the right department — no questions, no wrong corridor.',
      },
      issueImage: scenarioImg('clinics', 1, 'issue'),
      fixImage: scenarioImg('clinics', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: { ar: 'ورقة تحوم… ثم تختفي', fr: 'Un ticket qui s\u2019envole… puis disparaît', en: 'A ticket that flies… then vanishes' },
      issueText: {
        ar: 'تذكرة رقم 47 تطير من يد، أخرى تبقى في جاكيت الشتاء، وثالثة في جيب طفل. في الصالة، أصابع تنقب في الجيوب بحثاً عن أرقام ضائعة.',
        fr: 'Le ticket n° 47 s\u2019envole, un autre reste dans la veste d\u2019hiver, un troisième au fond de la poche d\u2019un enfant — et des doigts fouillent partout.',
        en: 'Ticket #47 flies off, one stays in a winter jacket, another in a kid\u2019s pocket — and fingers dig through pockets everywhere.',
      },
      fixTitle: { ar: 'التذكرة رقمية لا تضيع', fr: 'Un ticket numérique qui ne se perd pas', en: 'A digital ticket can\u2019t get lost' },
      fixText: {
        ar: 'تذكرته تسكن في التطبيق: رقمها وترتيبها ووقتها المتوقع — وعندما يقترب دوره يهتز هاتفه قبل أن يهتز أي ورق.',
        fr: 'Son ticket vit dans l\u2019appli : numéro, position, heure estimée — et quand le tour approche, le téléphone vibre avant n\u2019importe quel papier.',
        en: 'His ticket lives in the app: number, position, estimated time — and when his turn nears, the phone buzzes before any paper would.',
      },
      issueImage: scenarioImg('clinics', 2, 'issue'),
      fixImage: scenarioImg('clinics', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: { ar: '«هل الزحام الآن؟» — المكالمة العاشرة', fr: '« C\u2019est bondé là-bas ? » — dixième appel', en: '“Is it crowded now?” — the tenth call' },
      issueText: {
        ar: 'استقبال المركز يرفع السماعة للمرة العاشرة قبل العاشرة صباحاً: «هل الزحام؟ كم الانتظار؟» — ولا جواب يطمئن أحداً على الهاتف.',
        fr: 'L\u2019accueil décroche pour la dixième fois avant 10 h : « C\u2019est bondé ? Ça attend combien ? » — et aucune réponse ne rassure vraiment.',
        en: 'Reception picks up for the tenth time before 10 AM: “Is it packed? How long?” — and no answer ever truly reassures.',
      },
      fixTitle: { ar: 'الحالة الحية قبل الخروج من البيت', fr: 'L\u2019état en direct avant de sortir', en: 'Live status before leaving home' },
      fixText: {
        ar: 'الزائر يفتح التطبيق من مطبخه: «المختبر: 8 في الانتظار · الأشعة: هادئ». يقرر متى يخرج — والاستقبال أخيراً يشرب قهوتها وهي ساخنة.',
        fr: 'Le visiteur ouvre l\u2019appli depuis sa cuisine : « Labo : 8 en attente · Imagerie : tranquille ». Il décide quand partir — l\u2019accueil boit enfin son café chaud.',
        en: 'He opens the app from his kitchen: “Lab: 8 waiting · Imaging: quiet.” He decides when to leave — reception finally drinks her coffee hot.',
      },
      issueImage: scenarioImg('clinics', 3, 'issue'),
      fixImage: scenarioImg('clinics', 3, 'fix'),
    },
  ],
};

// ─── Lawyers ─────────────────────────────────────────────────────────────────

const LAWYERS: CategoryLandingDef = {
  slug: 'lawyers',
  dictionarySlug: 'LAW_FIRM',
  emoji: '⚖️',
  icon: Scale,
  image: '/landing/category-lawyers.png',
  name: { ar: 'مكاتب المحاماة', fr: 'Cabinets d\u2019avocats', en: 'Law offices' },
  menuHint: { ar: 'موكلون يحضرون في موعدهم', fr: 'Des clients ponctuels', en: 'Clients who arrive on time' },
  entityName: { ar: 'مكتبك', fr: 'Votre cabinet', en: 'Your office' },
  accent: {
    gradient: 'from-amber-500 to-orange-600',
    gradientSoft: 'from-amber-400/20 to-orange-500/10',
    softBg: 'bg-amber-50 dark:bg-amber-950/40',
    text: 'text-amber-600 dark:text-amber-400',
    ring: 'ring-amber-500/30',
    shadow: 'shadow-amber-500/30',
    border: 'border-amber-200/70 dark:border-amber-800/40',
    chipBg: 'bg-amber-100 dark:bg-amber-900/40',
  },
  heroTitle: {
    ar: 'القضايا تحتاج طوابير… الموكلون لا',
    fr: 'Les dossiers font la queue… pas les clients',
    en: 'Cases have queues… clients shouldn\u2019t',
  },
  heroSubtitle: {
    ar: 'بلاصتي يحوّل استقبال مكتبك إلى طابور هادئ: الموكل يحجز موعده، ينتظر حيث يشاء، ويصل عندما تكون أنت جاهزاً له — لا العكس.',
    fr: 'BLASTI transforme l\u2019accueil du cabinet en file paisible : le client réserve, attend où il veut et arrive quand VOUS êtes prêt — pas l\u2019inverse.',
    en: 'BLASTI turns your reception into a calm queue: the client books a slot, waits wherever they like, and arrives when YOU are ready — not the other way around.',
  },
  pains: [
    {
      title: { ar: 'الموعد المحدد بساعتين', fr: 'Le rendez-vous « entre 14 h et 16 h »', en: 'The two-hour appointment window' },
      text: {
        ar: '«تعال بين الثانية والأربعة» تعني أن الموكل يخطف يومه كله. مع بلاصتي يعرف وقته بالدقيقة ويحضر فقط عند الاستدعاء.',
        fr: '« Passez entre 14 h et 16 h » vole une journée entière au client. Avec BLASTI, il connaît son créneau à la minute près et vient à l\u2019appel.',
        en: '“Come between 2 and 4” steals a client\u2019s whole day. With BLASTI they know their slot to the minute and show up only when called.',
      },
    },
    {
      title: { ar: 'أجرك بالساعة ووقتك يُهدر', fr: 'Vous facturez à l\u2019heure… le temps perdu', en: 'You bill by the hour; waiting wastes it' },
      text: {
        ar: 'كل دقيقة تشرح فيها «من هو التالي» هي دقيقة غير مفوترة. بلاصتي يدير الترتيب فتتفرغ للقضايا — حيث المال فعلاً.',
        fr: 'Chaque minute à expliquer « qui est le suivant » est une minute non facturée. BLASTI gère l\u2019ordre, vous restez sur les dossiers.',
        en: 'Every minute explaining “who\u2019s next” is an unbilled minute. BLASTI manages the order so you stay on the cases — where the money is.',
      },
    },
    {
      title: { ar: 'السرية في ممر الانتظار', fr: 'La confidentialité dans le couloir', en: 'Confidentiality in the hallway' },
      text: {
        ar: 'موكلان لقضيتين متقابلتين يجلسان متجاوران… موقف محرج. الطابور الافتراضي يجعل الجميع ينتظر من حيث يناسبه.',
        fr: 'Deux clients d\u2019affaires opposées côte à côte… gênant. La file virtuelle laisse chacun attendre où bon lui semble.',
        en: 'Two clients of opposing cases seated side by side… awkward. The virtual queue lets everyone wait wherever suits them.',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'مصطلح «الموكل» في كل مكان', fr: '« Client » partout dans l\u2019interface', en: '“Client” vocabulary everywhere' },
      text: { ar: 'واجهة المكتب تخاطب الموكلين بمصطلحاتهم — لا «عملاء متجر».', fr: 'L\u2019interface parle « clients » avec le vocabulaire du cabinet — pas celui d\u2019une boutique.', en: 'The UI speaks legal — “clients”, not “shoppers”.' },
    },
    {
      title: { ar: 'حجز موعد بنقرة الموكل', fr: 'Réservation par le client lui-même', en: 'Self-serve appointment booking' },
      text: { ar: 'الموكل يختار من الأوقات المفتوحة — وأنت تُبقي تحكمك الكامل بالجدول.', fr: 'Le client choisit parmi vos créneaux ouverts — vous gardez le contrôle du planning.', en: 'Clients pick from your open slots — you keep full control of the calendar.' },
    },
    {
      title: { ar: 'انتظار خارج المكتب', fr: 'L\u2019attente hors des murs', en: 'Waiting outside the office' },
      text: { ar: 'الموكل ينتظر في سيارته أو في قاعة المحكمة المجاورة — التنبيه يصله قبل دوره.', fr: 'Le client attend dans sa voiture ou au tribunal d\u2019à côté — l\u2019alerte arrive avant son tour.', en: 'Clients wait in their car or at the court next door — alerted just before their turn.' },
    },
    {
      title: { ar: 'فروع متعددة بسجل واحد', fr: 'Plusieurs bureaux, un seul registre', en: 'Multiple offices, one ledger' },
      text: { ar: 'مكتب وسط المدينة وفرع آخر؟ طوابير منفصلة وإدارة موحدة.', fr: 'Cabinet centre-ville et antenne ? Des files séparées, une gestion unifiée.', en: 'Downtown office plus a branch? Separate queues, unified management.' },
    },
    {
      title: { ar: 'سجل حضور الموكلين', fr: 'Historique de présence', en: 'Attendance history' },
      text: { ar: 'من حضر ومتى وكم استغرقت الجلسة — مفيد للفاتورة وللذاكرة المهنية.', fr: 'Qui est venu, quand, combien de temps — utile pour la facturation comme pour la mémoire du cabinet.', en: 'Who came, when, how long it took — useful for billing and professional memory.' },
    },
    {
      title: { ar: 'لا سكرتارية مرهقة', fr: 'Fin de la secrétaire-métronome', en: 'No more secretary-as-metronome' },
      text: { ar: 'الاستدعاء بنقرة، والباقي يصل إلى هاتف الموكل مباشرة.', fr: 'Un clic pour appeler — le reste arrive directement sur le téléphone du client.', en: 'One tap calls the client; the rest arrives on their phone.' },
    },
  ],
  steps: [
    {
      title: { ar: 'أنشئ مكتبك في بلاصتي', fr: 'Créez votre cabinet sur BLASTI', en: 'Create your office on BLASTI' },
      text: { ar: 'الاسم، الفرع، الخدمات (استشارة، متابعة ملف، توقيع عقد…).', fr: 'Nom, antenne, prestations (consultation, suivi de dossier, signature…).', en: 'Name, branch, services (consultation, case follow-up, contract signing…).' },
    },
    {
      title: { ar: 'شارك رمز مكتبك', fr: 'Partagez le code du cabinet', en: 'Share your office code' },
      text: { ar: 'رمز QR على الباب أو في التوقيع البريدي — الموكل يصله بالطابور فوراً.', fr: 'Un QR sur la porte ou dans la signature mail — le client rejoint la file aussitôt.', en: 'A QR on the door or in your email signature — clients join instantly.' },
    },
    {
      title: { ar: 'اتصل بالموكل عندما تكون جاهزاً', fr: 'Appelez le client quand vous êtes prêt', en: 'Call the client when you are ready' },
      text: { ar: 'دور الموكل يُستدعى في الوقت المحدد — سمعتك في الالتزام تنمو.', fr: 'Le tour du client est appelé à l\u2019heure — votre réputation de ponctualité grandit.', en: 'Each client is called exactly on time — your punctuality reputation compounds.' },
    },
  ],
  funFact: {
    ar: 'المحامي الذي يلتزم بمواعيده لا يفقد موكلاً واحداً… ويكسب ضعفهم. الالتزام ليس فضيلة أخلاقية فقط؛ إنه استراتيجية نمو.',
    fr: 'L\u2019avocat ponctuel ne perd aucun client… il en gagne le double. La ponctualité n\u2019est pas qu\u2019une vertu : c\u2019est une stratégie de croissance.',
    en: 'The lawyer who runs on time loses no clients and wins double. Punctuality isn\u2019t just a virtue; it\u2019s a growth strategy.',
  },
  quote: {
    text: { ar: 'أول مرة يدخل موكلي ويقول «في الوقت تماماً».', fr: 'Première fois qu\u2019un client entre en disant « pile à l\u2019heure ».', en: 'The first time a client walked in and said “exactly on time.”' },
    author: { ar: 'محامٍ — قسنطينة', fr: 'Avocat — Constantine', en: 'Attorney — Constantine' },
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: { ar: 'طابور يحمل ملفات', fr: 'Une file qui porte des dossiers', en: 'A queue carrying folders' },
      issueText: {
        ar: 'أمام المكتب صفيّة من الموكلين، كل واحد تحت إبطه ملف أسمر وورق يرفرف في الريح — و«من قبلي؟» تسألها الأعين قبل الألسن.',
        fr: 'Devant l\u2019office, une rangée de clients, chacun un dossier brun sous le bras et des papiers qui claquent au vent — « qui avant moi ? » se lit dans les yeux.',
        en: 'Outside the office, a line of clients, each with a brown folder under the arm, papers flapping in the wind — “who\u2019s ahead of me?” written in their eyes.',
      },
      fixTitle: { ar: 'التذكرة من داخل البيت', fr: 'Le ticket depuis son propre bureau', en: 'A ticket from his own desk' },
      fixText: {
        ar: 'السيد حمدي يرتّب أوراقه على طاولته، يأخذ تذكرة افتراضية من هاتفه ويقرأ ترتيبه وهو ما زال في بيته — لا في الشارع.',
        fr: 'Me Hamdi range ses papiers sur sa table, prend un ticket virtuel au téléphone et lit sa position… chez lui, pas dans la rue.',
        en: 'Me Hamdi sorts his papers at his desk, takes a virtual ticket on his phone and reads his spot — at home, not in the street.',
      },
      issueImage: scenarioImg('lawyers', 1, 'issue'),
      fixImage: scenarioImg('lawyers', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: { ar: '«ارجع غداً» — رحلة بلا ثمرة', fr: '« Revenez demain » — un trajet pour rien', en: '“Come back tomorrow” — a trip for nothing' },
      issueText: {
        ar: 'عبر المدينة تحت الشمس الحارقة، الملف تحت الإبط، ليقول له الموظف: «وثيقة ناقصة… ارجع غداً». يوم كامل ذهب في الطريق لا في القضية.',
        fr: 'Traverser la ville sous le soleil, dossier sous le bras, pour entendre : « il manque une pièce… revenez demain ». Une journée perdue en trajet, pas en dossier.',
        en: 'Crossing town under the burning sun, folder under the arm, only to hear: “a document is missing… come back tomorrow.” A whole day spent commuting, not case-working.',
      },
      fixTitle: { ar: 'الإشعار يوفّر الرحلة', fr: 'La notification évite le trajet', en: 'The notification saves the trip' },
      fixText: {
        ar: 'حين تجهز الوثيقة أو يحين دوره، يصله إشعار واضح: «ملفك جاهز — غداً 10:30». لا رحلة بلا سبب، ولا شمس فوق الرأس بلا داعٍ.',
        fr: 'Quand la pièce est prête ou que son tour approche, une notification claire arrive : « votre dossier est prêt — demain 10 h 30 ». Zéro trajet inutile.',
        en: 'When the document is ready or his turn nears, a clear notification arrives: “your file is ready — tomorrow 10:30.” Zero wasted trips, zero sun for nothing.',
      },
      issueImage: scenarioImg('lawyers', 2, 'issue'),
      fixImage: scenarioImg('lawyers', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: { ar: 'مكتب مغطى بالملاحظات اللاصقة', fr: 'Un bureau enseveli sous les post-it', en: 'A desk buried in sticky notes' },
      issueText: {
        ar: 'ورقة لاصقة على كل زاوية، تقويم ورقي مليء بالشطب، وسكرتيرة تسأل كل موكِل: «متى كان موعدك بالضبط؟» — الذاكرة ليست نظاماً.',
        fr: 'Un post-it à chaque coin, un calendrier papier raturé, et une secrétaire qui demande : « c\u2019était pour quelle heure, déjà ? » — la mémoire n\u2019est pas un système.',
        en: 'A sticky note on every corner, a paper calendar full of crossings-out, and a secretary asking “what time was it, again?” — memory is not a system.',
      },
      fixTitle: { ar: 'تقويم رقمي نظيف وواضح', fr: 'Un calendrier numérique limpide', en: 'A clean digital calendar' },
      fixText: {
        ar: 'حجوزات المكتب كلها في شاشة واحدة: الفتحات الفارغة مضاءة بالأخضر، والسكرتيرة تنظر وتستدعي — لا ورقة تسقط من الطاولة بعد اليوم.',
        fr: 'Toutes les réservations sur un seul écran : les créneaux libres brillent en vert, la secrétaire regarde et appelle — plus aucun papier qui s\u2019envole.',
        en: 'All reservations on one screen: open slots glow green, the secretary looks and calls — no more papers falling off the desk.',
      },
      issueImage: scenarioImg('lawyers', 3, 'issue'),
      fixImage: scenarioImg('lawyers', 3, 'fix'),
    },
  ],
};

// ─── Barbers ─────────────────────────────────────────────────────────────────

const BARBERS: CategoryLandingDef = {
  slug: 'barbers',
  dictionarySlug: 'BARBER',
  emoji: '💈',
  icon: Scissors,
  image: '/landing/category-barbers.png',
  name: { ar: 'الحلاقة والتجميل', fr: 'Salons de coiffure', en: 'Barbers & salons' },
  menuHint: { ar: 'احتفظ بالقصة، وفّر الانتظار', fr: 'Gardez la coupe, perdez la file', en: 'Keep the fade, skip the wait' },
  entityName: { ar: 'صالونك', fr: 'Votre salon', en: 'Your shop' },
  accent: {
    gradient: 'from-rose-500 to-red-600',
    gradientSoft: 'from-rose-400/20 to-red-500/10',
    softBg: 'bg-rose-50 dark:bg-rose-950/40',
    text: 'text-rose-600 dark:text-rose-400',
    ring: 'ring-rose-500/30',
    shadow: 'shadow-rose-500/30',
    border: 'border-rose-200/70 dark:border-rose-800/40',
    chipBg: 'bg-rose-100 dark:bg-rose-900/40',
  },
  heroTitle: {
    ar: 'تخطَّ الطابور… واحتفظ بالقصة',
    fr: 'Sautez la file… gardez la coupe',
    en: 'Skip the wait… keep the fade',
  },
  heroSubtitle: {
    ar: 'الزبون يأخذ تذكرة من البيت، يرى عدد من قبله مباشرة، ويصل قبل دوره بقليل — والصالون يبقى ممتلئاً بالعمل لا بالانتظار.',
    fr: 'Le client prend un ticket chez lui, voit sa position en direct et arrive juste avant son tour — le salon reste plein de travail, pas d\u2019attente.',
    en: 'Clients grab a ticket from home, watch their position live, and arrive just before their turn — your shop stays full of work, not waiting.',
  },
  pains: [
    {
      title: { ar: 'زحام السبت', fr: 'Le rush du samedi', en: 'The Saturday rush' },
      text: {
        ar: 'أكثر يوم في الأسبوع وأكثره فوضى. بلاصتي يوزّع الزبائن على الوقت بدل تكدّسهم عند الباب — والماكينة لا تتوقف.',
        fr: 'Le jour le plus plein et le plus fou. BLASTI étale les clients dans le temps au lieu de les empiler à la porte — la tondeuse ne s\u2019arrête pas.',
        en: 'The fullest, craziest day of the week. BLASTI spreads clients across time instead of stacking them at the door — the clippers never stall.',
      },
    },
    {
      title: { ar: '«يا أخي، كم باقي؟»', fr: '« Frère, c\u2019est loin ? »', en: '“Bro, how long left?”' },
      text: {
        ar: 'تجيب عن هذا السؤال 30 مرة في اليوم. اترك الجواب للتطبيق: كل زبون يرى ترتيبه بنفسه.',
        fr: 'Vous répondez 30 fois par jour. Laissez l\u2019appli répondre : chaque client voit sa position lui-même.',
        en: 'You answer this 30 times a day. Let the app answer: every client sees their own position.',
      },
    },
    {
      title: { ar: 'زبون نظر للطابور… وقال سأعود', fr: 'Un client regarde la file… et « je repasserai »', en: 'A client looks at the line… and leaves' },
      text: {
        ar: 'الطابور الطويل يُخيف أكثر مما يستغرق فعلاً. الطابور الافتراضي يخفي الازدحام ويحتفظ بالزبون — رقمه في الترتيب لا جسده على الكرسي.',
        fr: 'Une file visible fait plus peur qu\u2019elle n\u2019est longue. La file virtuelle cache l\u2019affluence et garde le client — son numéro avance, pas son corps.',
        en: 'A visible line scares people more than it should. The virtual queue hides the crowd and keeps the client — their number moves, not their body.',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'تذكرة من البيت', fr: 'Ticket depuis la maison', en: 'Ticket from home' },
      text: { ar: 'الزبون يحجز دوره وهو على الطاولة أو على الأريكة.', fr: 'Le client réserve son tour depuis le canapé.', en: 'Clients book their turn from the couch.' },
    },
    {
      title: { ar: '«عدد من قبلك» حيّ', fr: '« X devant vous » en direct', en: 'Live “people ahead” counter' },
      text: { ar: 'يتحدّث مع كل استدعاء — لا مفاجآت ولا وعود كاذبة.', fr: 'Mis à jour à chaque appel — ni surprise ni fausse promesse.', en: 'Updates with every call — no surprises, no broken promises.' },
    },
    {
      title: { ar: 'الزوار عابرو الباب مرحّب بهم', fr: 'Les passants restent les bienvenus', en: 'Walk-ins stay welcome' },
      text: { ar: 'تذكرة سريعة من الكشك أو منك مباشرة — يندمجون في نفس الطابور.', fr: 'Ticket rapide à la borne ou par vous — ils rejoignent la même file.', en: 'Quick kiosk ticket or you add them in — same queue, zero fuss.' },
    },
    {
      title: { ar: 'خدمات متعددة في طابور واحد', fr: 'Plusieurs services, une file', en: 'Multiple services, one queue' },
      text: { ar: 'حلاقة، لحية، أطفال — الزبون يختار الخدمة والطابور يرتّب.', fr: 'Coupe, barbe, enfants — le client choisit, la file s\u2019organise.', en: 'Cut, beard, kids — clients pick the service, the queue sorts itself.' },
    },
    {
      title: { ar: 'سجل الزبائن الدائمين', fr: 'Historique des habitués', en: 'Regulars\u2019 history' },
      text: { ar: 'من يأتي كل أسبوع؟ وما تفضيلاته؟ اقرأ سجل الزبون قبل أن يجلس.', fr: 'Qui vient chaque semaine ? Ses préférences ? Consultez l\u2019historique avant qu\u2019il s\u2019assoie.', en: 'Who comes weekly? Their preferences? Read the history before they sit down.' },
    },
    {
      title: { ar: 'يومك بالأرقام', fr: 'Votre journée en chiffres', en: 'Your day in numbers' },
      text: { ar: 'عدد الزبائن، متوسط الخدمة، ساعة الذروة — اعرف متى تضيف كرسيّاً ثانياً.', fr: 'Clients du jour, durée moyenne, heure de pointe — sachez quand ajouter un second fauteuil.', en: 'Daily clients, average service time, peak hour — know when to add a second chair.' },
    },
  ],
  steps: [
    {
      title: { ar: 'سجّل صالونك', fr: 'Inscrivez votre salon', en: 'Register your shop' },
      text: { ar: 'دقيقتان: الاسم، الخدمات، أسعارك إن أردت.', fr: 'Deux minutes : nom, services, prix si vous voulez.', en: 'Two minutes: name, services, prices if you like.' },
    },
    {
      title: { ar: 'علّق رمز QR', fr: 'Collez le QR', en: 'Put up your QR' },
      text: { ar: 'على المرآة أو الباب — كل من يمسحه يدخل الطابور فوراً.', fr: 'Sur le miroir ou la porte — un scan et le client est dans la file.', en: 'On the mirror or the door — one scan and they\u2019re in the queue.' },
    },
    {
      title: { ar: 'حلّق بسلام', fr: 'Coupez en paix', en: 'Cut in peace' },
      text: { ar: 'بلاصتي يستدعي التالي، والزبائن يحضرون في توقيتهم — أنت تبتكر الحلاقة لا الانتظار.', fr: 'BLASTI appelle le suivant ; les clients arrivent à l\u2019heure — vous créez des coupes, pas de l\u2019attente.', en: 'BLASTI calls the next one; clients arrive on time — you craft cuts, not waiting rooms.' },
    },
  ],
  funFact: {
    ar: 'الصالون يخسر في المتوسط 19 زائراً كل سبت لأن الطابور «يبدو» طويلاً. بلاصتي يخفي الطابور، يحتفظ بالزبائن، ويحوّل الزحام إلى جدول.',
    fr: 'Un salon perd en moyenne 19 clients chaque samedi parce que la file PARAÎT longue. BLASTI la cache, garde les clients et transforme l\u2019affluence en planning.',
    en: 'A shop loses ~19 walk-ins every Saturday because the line LOOKS long. BLASTI hides the line, keeps the clients, and turns the rush into a schedule.',
  },
  quote: {
    text: { ar: 'السبت صار يشبه بقية الأسبوع… ومداخيلي تعترف بذلك.', fr: 'Le samedi ressemble enfin aux autres jours… et mon chiffre d\u2019affaires approuve.', en: 'Saturday finally feels like any other day… and my revenue agrees.' },
    author: { ar: 'حلاق — سطيف', fr: 'Barbier — Sétif', en: 'Barber — Sétif' },
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: { ar: 'زحام الجمعة في حارة المدينة', fr: 'Le rush du vendredi dans la ruelle', en: 'The Friday rush in the medina alley' },
      issueText: {
        ar: 'ليلة العيد، الصف أمام الصالون يصل إلى الحانوت المجاور: شباب بأفواه مستعجلة، أمهات يحملن أطفالاً — وساعة كاملة تحت الشمس.',
        fr: 'La veille de l\u2019Aïd, la file devant le salon touche la boutique d\u2019à côté : jeunes impatients, mamans avec enfants — une heure entière au soleil.',
        en: 'The night before Eid, the line reaches the next shop: impatient guys, moms holding kids — a full hour in the sun.',
      },
      fixTitle: { ar: 'حجز من البيت… مع كأس شاي', fr: 'Une réservation depuis la maison… thé inclus', en: 'Booking from home… mint tea included' },
      fixText: {
        ar: 'كريم يحجز موعده من الأريكة وكأس الشاي في يده: «دورك غداً على الساعة الخامسة». الجمعة صارت للاستجمام لا للاصطفاف.',
        fr: 'Karim réserve depuis le canapé, un thé à la menthe à la main : « votre créneau demain 17 h ». Le vendredi redevient détente, pas attente.',
        en: 'Karim books from the couch, mint tea in hand: “your slot, tomorrow 5 PM.” Friday is for relaxing again, not queueing.',
      },
      issueImage: scenarioImg('barbers', 1, 'issue'),
      fixImage: scenarioImg('barbers', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: { ar: 'بنش الانتظار: أطفال يبكون', fr: 'Le banc d\u2019attente : enfants en larmes', en: 'The waiting bench: crying kids' },
      issueText: {
        ar: 'بنش واحد وثلاثة عشر جالساً؛ طفلٌ ملّ من الانتظار بدأ يبكي، والباب يُفتح كل دقيقة ليزيد الازدحام.',
        fr: 'Un banc pour treize personnes ; un enfant, ennuyé d\u2019attendre, finit par pleurer, et chaque ouverture de porte apporte encore du monde.',
        en: 'One bench, thirteen seated; a kid bored of waiting starts crying, and every door swing brings more waiting.',
      },
      fixTitle: { ar: 'يدخل في توقيته… إلى الكرسي مباشرة', fr: 'Il arrive à l\u2019heure… et file au fauteuil', en: 'He arrives on time… straight to the chair' },
      fixText: {
        ar: 'يوسف يصل في الدقيقة المحددة فيجلس على كرسي الحلاقة مباشرة: لا بنش مزدحم ولا طفل يبكي — الصالون هادئ والماكينة تتكلم.',
        fr: 'Youssef arrive à la minute choisie et s\u2019installe directement au fauteuil : ni banc bondé ni enfant en larmes — le salon est calme, la tondeuse parle.',
        en: 'Youssef arrives at his exact minute and goes straight to the chair: no crowded bench, no crying kid — the shop is calm, the clippers do the talking.',
      },
      issueImage: scenarioImg('barbers', 2, 'issue'),
      fixImage: scenarioImg('barbers', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: { ar: '«التالي!» — والدفتر الممزق', fr: '« Le suivant ! » — et le carnet déchiré', en: '“Next!” — and the torn notebook' },
      issueText: {
        ar: 'الحلاق يرفع صوته فوق ضجيج الماكينات: «التالي!» — ثم يقلّب دفتراً ورقياً ممزقاً يبحث عن ترتيب ضاع منذ الصباح.',
        fr: 'Le barbier crie par-dessus les tondeuses : « Le suivant ! » — puis fouille un carnet déchiré où l\u2019ordre s\u2019est perdu dès le matin.',
        en: 'The barber shouts over the clippers: “Next!” — then flips through a torn notebook where the order got lost since morning.',
      },
      fixTitle: { ar: 'ضغطة على التابلت… والاسم يُنادى', fr: 'Un clic sur la tablette… et le nom est appelé', en: 'One tap on the tablet… the name is called' },
      fixText: {
        ar: 'على التابلت قائمة مرتبة بالأسماء والأوقات؛ ضغطة واحدة فيصل «دورك يا محمد» إلى هاتف صاحبه — والصالون أخيراً منظّم.',
        fr: 'Sur la tablette, une liste ordonnée ; un clic et « c\u2019est votre tour, Mohamed » arrive sur le téléphone du client — le salon est enfin organisé.',
        en: 'On the tablet sits one tidy list; one tap and “your turn, Mohamed” lands on his phone — the shop finally runs organized.',
      },
      issueImage: scenarioImg('barbers', 3, 'issue'),
      fixImage: scenarioImg('barbers', 3, 'fix'),
    },
  ],
};

// ─── Banks ───────────────────────────────────────────────────────────────────

const BANKS: CategoryLandingDef = {
  slug: 'banks',
  dictionarySlug: 'BANK',
  emoji: '🏦',
  icon: Landmark,
  image: '/landing/category-banks.png',
  name: { ar: 'البنوك ومؤسسات المال', fr: 'Banques & finance', en: 'Banks & finance' },
  menuHint: { ar: 'آلة الأرقام أصبحت في الجيب', fr: 'Le ticket tient dans la poche', en: 'The ticket machine went mobile' },
  entityName: { ar: 'وكالتك', fr: 'Votre agence', en: 'Your branch' },
  accent: {
    gradient: 'from-violet-500 to-purple-600',
    gradientSoft: 'from-violet-400/20 to-purple-500/10',
    softBg: 'bg-violet-50 dark:bg-violet-950/40',
    text: 'text-violet-600 dark:text-violet-400',
    ring: 'ring-violet-500/30',
    shadow: 'shadow-violet-500/30',
    border: 'border-violet-200/70 dark:border-violet-800/40',
    chipBg: 'bg-violet-100 dark:bg-violet-900/40',
  },
  heroTitle: {
    ar: 'آلة الأرقام أصبحت في الجيب',
    fr: 'Le distributeur de tickets tient désormais dans la poche',
    en: 'The ticket machine went mobile',
  },
  heroSubtitle: {
    ar: 'الزبون يأخذ رقمه قبل أن يصل الوكالة، يتابع ترتيبه حياً، ويحضر عند الاستدعاء — والصالة تبقى هادئة حتى في وقت الغداء.',
    fr: 'Le client prend son numéro avant même d\u2019arriver, suit sa position en direct et se présente à l\u2019appel — le hall reste calme même à l\u2019heure du déjeuner.',
    en: 'Clients take their number before they even arrive, follow it live, and show up when called — the hall stays calm even at lunchtime.',
  },
  pains: [
    {
      title: { ar: 'زحام الغداء على ثلاثة كاونترات', fr: 'Le flot de midi sur trois guichets', en: 'The lunchtime flood on 3 counters' },
      text: {
        ar: 'ساعة الذروة تحوّل الصالة إلى ساحة. بلاصتي يوزّع الزبائن على الكاونترات والخدمات — سحب، تحويل، تمويل — بترتيب ذكي.',
        fr: 'L\u2019heure de pointe transforme le hall en place publique. BLASTI répartit les clients par guichet et par service — retrait, virement, crédit — intelligemment.',
        en: 'Rush hour turns the hall into a plaza. BLASTI distributes clients across counters and services — withdrawals, transfers, loans — intelligently.',
      },
    },
    {
      title: { ar: 'أرقام ورقية تنتهي وتُنسى', fr: 'Des numéros papier qui s\u2019épuisent', en: 'Paper numbers that run out and get forgotten' },
      text: {
        ar: 'بكرة الأرقام يفرغ في منتصف اليوم، وأرقام تتداول بين الأيدي. بلاصتي رقم واحد لكل زبون، محفوظ ومتحقق ومُتتبَّع.',
        fr: 'Le rouleau vide à midi et les numéros circulent de main en main. BLASTI : un numéro par client, conservé, vérifié et tracé.',
        en: 'The roll empties by noon and numbers get traded around. BLASTI: one number per client, stored, verified, traceable.',
      },
    },
    {
      title: { ar: 'أدوار ضائعة ومقاعد فارغة', fr: 'Des tours perdus, des sièges vides', en: 'Lost turns, empty seats' },
      text: {
        ar: 'الرقم يُنادى ولا أحد يجيب — هل خرج؟ هل نسي؟ بلاصتي يتتبع الحضور، يعيد الجدولة تلقائياً، والكاونتر لا يتوقف.',
        fr: 'Un numéro appelé sans réponse — sorti ? oublié ? BLASTI suit la présence, replanifie automatiquement, le guichet ne s\u2019arrête pas.',
        en: 'A number is called, nobody answers — stepped out? forgot? BLASTI tracks presence, reschedules automatically, and the counter never stalls.',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'توجيه تلقائي للخدمة الصحيحة', fr: 'Routage automatique vers le bon guichet', en: 'Auto-routing to the right counter' },
      text: { ar: 'الزبون يختار الخدمة، والطابور المناسب يفتح له — بدون استجواب الاستقبال.', fr: 'Le client choisit le service, la bonne file s\u2019ouvre — sans passer par l\u2019accueil.', en: 'Clients pick the service; the right queue opens — no front-desk interrogation.' },
    },
    {
      title: { ar: 'شاشة استدعاء للصالة', fr: 'Écran d\u2019appel pour le hall', en: 'Call display for the hall' },
      text: { ar: 'لوحة TV بالرقم المستدعى والكاونتر — تُرضي الجميع حتى من آخر الصالة.', fr: 'Un écran TV affiche le numéro appelé et le guichet — lisible du fond du hall.', en: 'A TV board shows the called number and counter — readable from the back of the hall.' },
    },
    {
      title: { ar: 'نوافذ أولوية عند الحاجة', fr: 'Guichets prioritaires au besoin', en: 'Priority windows on demand' },
      text: { ar: 'كبار السن، أصحاب الإعاقة، العمليات الكبيرة — افتح نوافذ أولوية بضغطة.', fr: 'Seniors, PMR, opérations lourdes — ouvrez un guichet prioritaire en un clic.', en: 'Seniors, accessibility, big operations — open priority windows with one click.' },
    },
    {
      title: { ar: 'وضع دخول للموظفين فقط', fr: 'Mode connexion agents uniquement', en: 'Staff-login-only mode' },
      text: { ar: 'أجهزة الوكالة تُفتح بحساب موظف — لا زبون يلمس الكونسول.', fr: 'Les postes de l\u2019agence s\u2019ouvrent par compte agent — aucun client ne touche la console.', en: 'Branch devices unlock with staff accounts — no client ever touches the console.' },
    },
    {
      title: { ar: 'تقارير لكل وكالة', fr: 'Rapports par agence', en: 'Per-branch reports' },
      text: { ar: 'انتظار لكل خدمة، ذروة لكل يوم، إنتاجية لكل كاونتر — عارض الإدارة يلخّصها لك.', fr: 'Attente par service, pic par jour, rendement par guichet — le tableau admin synthétise tout.', en: 'Wait per service, peak per day, throughput per counter — the admin dashboard digests it all.' },
    },
    {
      title: { ar: 'متوافق مع الحجز عبر الإنترنت', fr: 'Compatible réservation en ligne', en: 'Works with online booking' },
      text: { ar: 'الزبون يحجز موعداً للأعمال الكبيرة ويصل كضيف — لا كرقم في عاصفة.', fr: 'Le client réserve un créneau pour une opération lourde et arrive comme un invité.', en: 'Clients book a slot for big operations and arrive like guests, not numbers in a storm.' },
    },
  ],
  steps: [
    {
      title: { ar: 'عرّف الخدمات والكاونترات', fr: 'Définissez services et guichets', en: 'Define services and counters' },
      text: { ar: 'سحب، تحويل، تمويل، عملاء الشركات — كل خدمة بطابورها.', fr: 'Retrait, virement, crédit, entreprises — chaque service avec sa file.', en: 'Withdrawals, transfers, loans, corporate — each service with its queue.' },
    },
    {
      title: { ar: 'انشر النقاط في الصالة', fr: 'Déployez les points dans le hall', en: 'Deploy across the hall' },
      text: { ar: 'كشك، رمز QR، شاشة عرض — التثبيت يكتمل في يوم واحد.', fr: 'Borne, QR, écran d\u2019affichage — l\u2019installation se fait en une journée.', en: 'Kiosk, QR, display board — deployed in a single day.' },
    },
    {
      title: { ar: 'راقب واحكم بالأرقام', fr: 'Pilotez avec les chiffres', en: 'Steer with the numbers' },
      text: { ar: 'فتح كاونتر إضافي في الذروة أصبح قرار بيانات لا قرار حظ.', fr: 'Ouvrir un guichet de plus au pic devient une décision de données, pas de chance.', en: 'Opening an extra counter at peak becomes a data decision, not a guess.' },
    },
  ],
  funFact: {
    ar: 'أول آلة أرقام وُضعت في بنك عام 1921 — وحتى اليوم، بعد قرن كامل، ما زال الزبون ينتظر واقفاً. بلاصتي قرر أن ينقل القرن إلى هاتفه.',
    fr: 'La première machine à tickets bancaires date de 1921 — un siècle plus tard, le client attend toujours debout. BLASTI a décidé de faire passer le siècle au téléphone.',
    en: 'The first bank ticket machine dates to 1921 — a century later, clients still stand around waiting. BLASTI decided to move the century into their phones.',
  },
  quote: {
    text: { ar: 'الصالة صارت تُشبه المكتبة أكثر من سوق يوم الأحد.', fr: 'Le hall ressemble enfin à une bibliothèque plutôt qu\u2019au souk du dimanche.', en: 'The hall finally resembles a library instead of a Sunday market.' },
    author: { ar: 'مدير وكالة بنكية — البليدة', fr: 'Directeur d\u2019agence bancaire — Blida', en: 'Branch manager — Blida' },
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: { ar: 'قبل رفع الستارة', fr: 'Avant le lever du rideau', en: 'Before the shutters open' },
      issueText: {
        ar: 'الفجر، والصف أمام البنك يطول: كبار السن بحقائبهم، وموظفون يوازنون بين البطاقة والوقت — والجميع يراقب الستارة المعدنية التي لا تتحرك.',
        fr: 'À l\u2019aube, la file s\u2019allonge devant la banque : seniors avec leurs sacs, employés qui négocient avec leur montre — tous fixent le rideau métallique immobile.',
        en: 'At dawn, the line grows in front of the bank: seniors with their bags, employees racing the clock — all staring at the motionless metal shutter.',
      },
      fixTitle: { ar: 'رقمك من طاولة الفطور', fr: 'Votre numéro depuis la table du petit-déjeuner', en: 'Your number from the breakfast table' },
      fixText: {
        ar: 'السيدة أمينة تأخذ رقمها من التطبيق وهي على الطاولة: «أنت رقم 12، ثلاثة من قبلك». تخرج من البيت بعد الفطور بهدوء تام.',
        fr: 'Mme Amina prend son numéro depuis l\u2019appli, à table : « vous êtes n° 12, trois devant vous ». Elle sort de chez elle l\u2019esprit tranquille.',
        en: 'Mrs. Amina takes her number from the app at the table: “you\u2019re #12, three ahead of you.” She leaves home after breakfast, completely at ease.',
      },
      issueImage: scenarioImg('banks', 1, 'issue'),
      fixImage: scenarioImg('banks', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: { ar: 'ورقة صغيرة… وذوبان في الصالة', fr: 'Un minuscule ticket… et la panique au hall', en: 'A tiny ticket… and hallway panic' },
      issueText: {
        ar: 'تذكرة الرقم اختلطت بفاتورة الغاز في الجيب. ينادون الرقم 31 — لا أحد يجيب. يفتش الجيوب بيد سريعة والرقم يُنادى للمرة الثالثة.',
        fr: 'Le ticket s\u2019est mêlé à la facture de gaz dans la poche. On appelle le n° 31 — personne. Les mains fouillent, et l\u2019appel se répète pour la troisième fois.',
        en: 'The ticket got mixed with the gas bill in his pocket. They call #31 — no answer. Hands dig as the number is called a third time.',
      },
      fixTitle: { ar: 'اهتزاز الهاتف يقودك إلى الكاونتر', fr: 'La vibration du téléphone guide jusqu\u2019au guichet', en: 'The phone buzz leads to the counter' },
      fixText: {
        ar: 'الهاتف يهتز برسالة واضحة: «رقمك — الكاونتر 4». ينهض بهدوء، يبتسم، ويصل إلى الكاونتر الصحيح من أول مرة.',
        fr: 'Le téléphone vibre avec un message clair : « votre tour — guichet 4 ». Il se lève tranquillement, sourit, et atteint le bon guichet du premier coup.',
        en: 'The phone buzzes with a clear message: “your turn — counter 4.” He rises calmly, smiles, and reaches the right counter on the first try.',
      },
      issueImage: scenarioImg('banks', 2, 'issue'),
      fixImage: scenarioImg('banks', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: { ar: 'صالة تشبه المتاهة', fr: 'Un hall digne d\u2019un labyrinthe', en: 'A hall like a maze' },
      issueText: {
        ar: 'ثلاثة صفوف تتشابك وإشارات متضاربة: «هنا؟ لا، هناك!» — زبون يقف في طابور التحويلات وهو يحتاج التمويل، فيعود إلى النهاية.',
        fr: 'Trois files entremêlées, des indications contradictoires : « ici ? non, là-bas ! » — un client s\u2019est planté de file pour un crédit : retour à la fin.',
        en: 'Three tangled lines, conflicting directions: “here? no, over there!” — a client joins transfers while needing a loan: back to the end he goes.',
      },
      fixTitle: { ar: 'الشاشة والهاتف يتفقان: هذا كاونترك', fr: 'L\u2019écran et le téléphone d\u2019accord : voici votre guichet', en: 'Screen and phone agree: this is your counter' },
      fixText: {
        ar: 'شاشة الصالة وهاتفه يقولان الشيء نفسه: الرقم والكاونتر بوضوح تام. الصفوف تختصر نفسها، والصالة تتنفس أخيراً.',
        fr: 'L\u2019écran du hall et son téléphone disent la même chose : numéro et guichet, limpides. Les files se raccourcissent, le hall respire enfin.',
        en: 'The hall screen and his phone say the same thing: number and counter, crystal clear. Lines shorten themselves; the hall finally breathes.',
      },
      issueImage: scenarioImg('banks', 3, 'issue'),
      fixImage: scenarioImg('banks', 3, 'fix'),
    },
  ],
};

// ─── Registry ────────────────────────────────────────────────────────────────

export const CATEGORY_LANDINGS: CategoryLandingDef[] = [DOCTORS, CLINICS, LAWYERS, BARBERS, BANKS];

export function getCategoryLanding(slug: string | null | undefined): CategoryLandingDef {
  if (slug) {
    const found = CATEGORY_LANDINGS.find((c) => c.slug === slug.toLowerCase());
    if (found) return found;
  }
  return CATEGORY_LANDINGS[0];
}

/** Language helper used by the component (falls back to ar). */
export function pick(def: L, lang: LandingLanguage): string {
  return def[lang] || def.ar;
}
