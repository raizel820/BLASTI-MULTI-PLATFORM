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
 * Design-package refresh — the copy now ports the uploaded BLASTI DZ landing
 * package (Arabic marketing copy for the Algerian market) verbatim, plus two
 * additions driven by that package:
 *   - `pains` becomes the hero's three quick-benefit chips (title + text).
 *   - `beforeAfter` renders the zip's scene-1 comparison: a rose-tinted
 *     "problem / before" card with its photo, an emerald-tinted "fix / after"
 *     card with its photo, and the per-category animated GIF story, all
 *     served from public/landing/dz/ (images) and public/landing/dz/gifs/ (MP4).
 *
 * Slugs map onto the AgencyCategory dictionary:
 *   doctors → DOCTOR    clinics → CLINIC    lawyers → LAW_FIRM
 *   barbers → BARBER    banks  → BANK (legacy free-text category, backfilled
 *                               into the dictionary by the admin Categories
 *                               Manager — kept as a public landing page).
 *
 * Copy rules: playful but concrete, "pain → relief" pairs, no jargon, and
 * always the same idea in ar/fr/en (Arabic is the primary audience; fr/en are
 * concise faithful renderings of the Arabic, not machine-literal).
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

/**
 * Design-package refresh — the zip's "one day, before vs after" story block
 * (scene 1 comparison): a rose-tinted problem card with its photo, an
 * emerald-tinted solution card with its photo, and the per-category animated
 * story VIDEO (MP4). Assets live under public/landing/dz/ and public/landing/dz/gifs/
 * (copied verbatim from the design package, unrenamed).
 */
export interface CategoryBeforeAfter {
  /** Section heading ("قصة يوم واحد في …"). */
  sectionTitle: L;
  /** Rose badge ("المشكلة اليومية — قبل بلاصتي"). */
  problemBadge: L;
  problemTitle: L;
  problemText: L;
  /** /landing/dz/<slug>-before.jpg */
  problemImg: string;
  /** Emerald badge ("الحل العملي — مع بلاصتي"). */
  fixBadge: L;
  fixTitle: L;
  fixText: L;
  /** /landing/dz/<slug>-after.jpg */
  fixImg: string;
  /** /landing/dz/gifs/<slug>-story.mp4 (0.6.157 — the 2.4MB GIFs were
   * recompressed to ~250KB H.264 MP4s to keep the repo download under 40MB) */
  storyVideo: string;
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
  /** Design-package refresh: the hero's three quick-benefit chips. */
  pains: Array<{ title: L; text: L }>;
  /**
   * 0.6.153 — the scenario section (the heart of the page): three chapters
   * of issue→fix scenes with animated illustrations. Optional: when absent
   * or empty the landing falls back to the classic pains cards.
   */
  scenario?: CategoryScenarioChapter[];
  /**
   * Design-package refresh — the zip's before/after comparison (scene 1
   * cards + photos + animated GIF story). Optional: rendered between the
   * hero area and the scenario chapters when present.
   */
  beforeAfter?: CategoryBeforeAfter;
  benefits: Array<{ title: L; text: L }>;
  steps: Array<{ title: L; text: L }>;
  funFact: L;
  quote: { text: L; author: L };
}

/** Path helper for the scenario illustrations (public/landing/scenarios/). */
function scenarioImg(slug: string, chapter: number, kind: 'issue' | 'fix'): string {
  return `/landing/scenarios/${slug}-${chapter}-${kind}.png`;
}

/* Design-package refresh — scene badges shared by every category's
   before/after block (identical labels across the five zip pages). */
const BA_PROBLEM_BADGE: L = {
  ar: 'المشكلة اليومية — قبل بلاصتي',
  fr: 'Le problème quotidien — avant BLASTI',
  en: 'The everyday problem — before BLASTI',
};
const BA_FIX_BADGE: L = {
  ar: 'الحل العملي — مع بلاصتي',
  fr: 'La solution pratique — avec BLASTI',
  en: 'The practical fix — with BLASTI',
};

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
    ar: 'عيادتك للطب… وليس لإدارة الطوابير والفوضى',
    fr: 'Votre cabinet est là pour soigner… pas pour gérer files et chaos',
    en: 'Your practice is for medicine… not for managing queues and chaos',
  },
  heroSubtitle: {
    ar: 'يأخذ المريض دوره من بيته، ويتابع تقدّم الطابور لحظة بلحظة، ويصل إلى عيادتك قبل موعد فحصه بدقائق فقط.',
    fr: 'Le patient prend son tour depuis chez lui, suit l’avancement de la file en direct et arrive à votre cabinet quelques minutes seulement avant son examen.',
    en: 'Patients take their turn from home, follow the queue minute by minute, and reach your clinic just minutes before their exam.',
  },
  pains: [
    {
      title: { ar: 'قاعة هادئة', fr: 'Une salle calme', en: 'A calm waiting room' },
      text: {
        ar: 'حضور المريض عند اقتراب دوره',
        fr: 'Le patient arrive quand son tour approche',
        en: 'Patients show up as their turn nears',
      },
    },
    {
      title: { ar: 'شفافية تامة', fr: 'Transparence totale', en: 'Total transparency' },
      text: {
        ar: 'لا «معريفة» ولا خلافات على الدور',
        fr: 'Ni piston ni disputes autour du tour',
        en: 'No favoritism, no fights over turns',
      },
    },
    {
      title: { ar: 'حجز هجين', fr: 'Réservation hybride', en: 'Hybrid booking' },
      text: {
        ar: 'للهاتف وكبار السن عبر الاستقبال',
        fr: 'Par téléphone et pour les seniors via l’accueil',
        en: 'By phone and for seniors through reception',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'مصطلحات طبية مخصصة', fr: 'Un vocabulaire médical dédié', en: 'Purpose-built medical vocabulary' },
      text: {
        ar: 'يعرض التطبيق «مريض» و«قاعة الفحص» في كل الشاشات بدل عبارات «العملاء والشبابيك».',
        fr: 'L’appli affiche « patient » et « salle d’examen » sur chaque écran, au lieu de « clients » et « guichets ».',
        en: 'The app says “patient” and “exam room” on every screen — not “customers” and “counters”.',
      },
    },
    {
      title: { ar: 'أولوية الحالات الاستعجالية', fr: 'Priorité aux cas urgents', en: 'Priority for urgent cases' },
      text: {
        ar: 'أدرج حالة مستعجلة بنقرة واحدة مع تحديث فوري لوقت الانتظار لباقي المرضى.',
        fr: 'Insérez un cas urgent en un clic : l’attente estimée des autres patients se met à jour instantanément.',
        en: 'Slot in an urgent case with one tap — everyone else’s estimated wait updates instantly.',
      },
    },
    {
      title: { ar: 'تسجيل هجين لكبار السن', fr: 'Enregistrement hybride pour les seniors', en: 'Hybrid sign-up for seniors' },
      text: {
        ar: 'سجّل المرضى الذين لا يملكون هاتفاً ذكياً من مكتب الاستقبال في الطابور نفسه.',
        fr: 'Inscrivez depuis l’accueil les patients sans smartphone, dans la même file.',
        en: 'Register phone-less patients at reception, straight into the same queue.',
      },
    },
    {
      title: { ar: 'تقدير وقت ذكي يتكيف تلقائياً', fr: 'Une estimation du temps qui s’adapte seule', en: 'Smart timing that self-adjusts' },
      text: {
        ar: 'إذا استغرق فحص وقتاً أطول، يتعدل الوقت المتوقع لكل مريض تلقائياً دون تدخل.',
        fr: 'Si un examen dure plus longtemps, l’heure prévue de chaque patient s’ajuste automatiquement.',
        en: 'If an exam runs long, every patient’s estimated time corrects itself with zero effort.',
      },
    },
    {
      title: { ar: 'شاشة عرض داخل قاعة الانتظار', fr: 'Écran d’affichage dans la salle d’attente', en: 'Display screen in the waiting room' },
      text: {
        ar: 'اعرض رقم المريض الحالي على شاشة تلفاز مع نداء صوتي واضح بالعربية والفرنسية.',
        fr: 'Affichez le patient en cours sur un écran TV avec un appel vocal clair, en arabe et en français.',
        en: 'Show the current patient on a TV screen with a clear voice call in Arabic and French.',
      },
    },
    {
      title: { ar: 'يعمل حتى عند انقطاع الإنترنت', fr: 'Fonctionne même sans Internet', en: 'Works even offline' },
      text: {
        ar: 'مزامنة تلقائية فورية عند عودة الشبكة حتى لا يتعطل عمل العيادة لحظة واحدة.',
        fr: 'Synchronisation automatique dès le retour du réseau — la consultation ne s’interrompt jamais.',
        en: 'Auto-sync the moment the network returns — the clinic never skips a beat.',
      },
    },
  ],
  steps: [
    {
      title: { ar: 'أنشئ ملف عيادتك', fr: 'Créez la fiche de votre cabinet', en: 'Create your practice profile' },
      text: {
        ar: 'أضف تخصصك، أوقات الفحص، ومتوسط مدة المعاينة في أقل من 3 دقائق.',
        fr: 'Ajoutez spécialité, horaires et durée moyenne de consultation en moins de 3 minutes.',
        en: 'Add your specialty, hours and average consult length in under 3 minutes.',
      },
    },
    {
      title: { ar: 'اطبع ملصق QR للباب', fr: 'Imprimez le sticker QR pour la porte', en: 'Print the door QR sticker' },
      text: {
        ar: 'ضعه على باب العيادة وشارك رابط الحجز مع مرضاك عبر الهاتف أو فيسبوك.',
        fr: 'Collez-le à la porte et partagez le lien de réservation par téléphone ou sur Facebook.',
        en: 'Stick it on the door and share the booking link by phone or on Facebook.',
      },
    },
    {
      title: { ar: 'استقبل مرضاك بهدوء', fr: 'Recevez vos patients en toute sérénité', en: 'Welcome patients calmly' },
      text: {
        ar: 'اضغط «المريض التالي» ليصل الإشعار مباشرة للمريض القادم في الوقت المثالي.',
        fr: 'Appuyez sur « patient suivant » : la notification part aussitôt vers le bon patient, au bon moment.',
        en: 'Tap “next patient” — the notification reaches the right person at the perfect moment.',
      },
    },
  ],
  funFact: {
    ar: 'يقضي المريض في المتوسط أكثر من ساعة في الانتظار مقابل فحص لا يتجاوز 10 دقائق. تقليص الانتظار داخل القاعة يرفع رضا المرضى ويحسّن تركيز الطبيب وطاقمه.',
    fr: 'En moyenne, le patient attend plus d’une heure pour une consultation qui ne dépasse pas 10 minutes. Réduire l’attente sur place améliore la satisfaction et la concentration du médecin comme de son équipe.',
    en: 'Patients spend on average more than an hour waiting for an exam that takes 10 minutes. Cutting in-room waiting lifts patient satisfaction and the whole team’s focus.',
  },
  quote: {
    text: {
      ar: 'منذ أن اعتمدنا بلاصتي، اختفى الازدحام الصباحي على الدرج وأصبحت المساعدة الطبية تركز على استقبال المرضى بدل الرد على عشرات الأسئلة المتكررة.',
      fr: 'Depuis BLASTI, l’agitation du matin sur l’escalier a disparu et notre assistante accueille les patients au lieu de répondre à des dizaines de questions répétées.',
      en: 'Since we adopted BLASTI, the morning crush on the stairs is gone and our assistant focuses on welcoming patients instead of answering dozens of repeated questions.',
    },
    author: { ar: 'طبيب عام — عيادة خاصة (الجزائر)', fr: 'Médecin généraliste — cabinet privé (Alger)', en: 'General practitioner — private clinic, Algiers' },
  },
  beforeAfter: {
    sectionTitle: {
      ar: 'قصة يوم واحد في الأطباء',
      fr: 'Une journée chez le médecin',
      en: 'One day at the doctor’s office',
    },
    problemBadge: BA_PROBLEM_BADGE,
    problemTitle: {
      ar: 'طابور الفجر في البرد على الدرج',
      fr: 'La file de l’aube, dans le froid, sur les marches',
      en: 'The dawn queue, in the cold, on the stairs',
    },
    problemText: {
      ar: 'مرضى وكبار سن وأمهات بأطفالهن يقفون أمام باب العمارة منذ السادسة صباحاً لحجز «لا ليست» قبل أن يفتح الطبيب، فتبدأ الفوضى والمشادات قبل فتح الباب.',
      fr: 'Patients, seniors et mères avec enfants attendent devant la porte dès 6 h pour décrocher leur ticket avant l’ouverture du médecin — et le chaos et les disputes commencent avant même le premier patient.',
      en: 'Patients, seniors and mothers with kids stand at the building door from 6 AM to grab a spot before the doctor opens — chaos and arguments before the day even starts.',
    },
    problemImg: '/landing/dz/doctors-before.jpg',
    fixBadge: BA_FIX_BADGE,
    fixTitle: {
      ar: 'حجز من البيت وصباح هادئ للجميع',
      fr: 'Réserver depuis la maison, un matin paisible pour tous',
      en: 'Booking from home, a calm morning for everyone',
    },
    fixText: {
      ar: 'يفتح الحجز تلقائياً في الوقت الذي تحدده، فيحجز المريض رقمه من هاتفه وهو في بيته، وتستقبل عيادتك أول مريض في جو منظم ومريح.',
      fr: 'Les réservations s’ouvrent automatiquement à l’heure que vous fixez : le patient prend son numéro depuis son canapé et votre cabinet accueille son premier patient dans une ambiance organisée et sereine.',
      en: 'Booking opens automatically at the time you set: the patient takes their number from the couch and your clinic welcomes its first patient in a calm, organized flow.',
    },
    fixImg: '/landing/dz/doctors-after.jpg',
    storyVideo: '/landing/dz/gifs/doctors-story.mp4',
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: {
        ar: 'طابور الفجر في البرد على الدرج',
        fr: 'La file de l’aube, dans le froid, sur les marches',
        en: 'The dawn queue, in the cold, on the stairs',
      },
      issueText: {
        ar: 'مرضى وكبار سن وأمهات بأطفالهن يقفون أمام باب العمارة منذ السادسة صباحاً لحجز «لا ليست» قبل أن يفتح الطبيب، فتبدأ الفوضى والمشادات قبل فتح الباب.',
        fr: 'Patients, seniors et mères avec enfants attendent devant la porte dès 6 h pour décrocher leur ticket avant l’ouverture du médecin — et le chaos et les disputes commencent avant même le premier patient.',
        en: 'Patients, seniors and mothers with kids stand at the building door from 6 AM to grab a spot before the doctor opens — chaos and arguments before the day even starts.',
      },
      fixTitle: {
        ar: 'حجز من البيت وصباح هادئ للجميع',
        fr: 'Réserver depuis la maison, un matin paisible pour tous',
        en: 'Booking from home, a calm morning for everyone',
      },
      fixText: {
        ar: 'يفتح الحجز تلقائياً في الوقت الذي تحدده، فيحجز المريض رقمه من هاتفه وهو في بيته، وتستقبل عيادتك أول مريض في جو منظم ومريح.',
        fr: 'Les réservations s’ouvrent automatiquement à l’heure que vous fixez : le patient prend son numéro depuis son canapé et votre cabinet accueille son premier patient dans une ambiance organisée et sereine.',
        en: 'Booking opens automatically at the time you set: the patient takes their number from the couch and your clinic welcomes its first patient in a calm, organized flow.',
      },
      issueImage: scenarioImg('doctors', 1, 'issue'),
      fixImage: scenarioImg('doctors', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: {
        ar: 'قاعة مكتظة وسؤال متكرر كل 5 دقائق',
        fr: 'Salle comble et la même question toutes les 5 minutes',
        en: 'A packed room, the same question every 5 minutes',
      },
      issueText: {
        ar: 'كراسٍ ممتلئة بالكامل، مرضى واقفون في الممر، وسؤال لا يتوقف للمساعدة الطبية: «شحال مازال عليا؟» مع ضغط نفسي وعدوى محتملة.',
        fr: 'Chaises prises, patients debout dans le couloir, et la question qui ne s’arrête pas : « Chhal mazal 3lia ? » (combien de temps encore ?) — stress et risques d’infection.',
        en: 'Every chair full, patients standing in the corridor, and the never-ending question: “How long left?” — psychological strain and possible infections.',
      },
      fixTitle: {
        ar: 'انتظار مريح في البيت أو المقهى',
        fr: 'Attendre confortablement chez soi ou au café',
        en: 'Wait comfortably at home or at the café',
      },
      fixText: {
        ar: 'يحسب بلاصتي الوقت المتبقي بدقة ويتكيف تلقائياً مع مدة كل فحص، فلا يدخل قاعة الانتظار إلا المريض الحالي والمريض التالي فقط.',
        fr: 'BLASTI calcule le temps restant au plus juste et s’adapte automatiquement à la durée de chaque examen : seuls le patient en cours et le suivant entrent dans la salle.',
        en: 'BLASTI tracks the remaining time precisely and adapts to each exam’s length — only the current and the next patient enter the waiting room.',
      },
      issueImage: scenarioImg('doctors', 2, 'issue'),
      fixImage: scenarioImg('doctors', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: {
        ar: 'ضياع الدور ومشادة عند الاستقبال',
        fr: 'Tour manqué et dispute à l’accueil',
        en: 'A missed turn and a scene at the front desk',
      },
      issueText: {
        ar: 'يخرج مريض خمس دقائق لجلب الماء أو الدواء فيعود ليجد دوره قد فات، فتبدأ المشادة: «علاش دخلتوه قبلي؟».',
        fr: 'Le patient sort cinq minutes chercher de l’eau ou un médicament, revient… et son tour est passé : « Pourquoi il est passé avant moi ? ».',
        en: 'A patient steps out five minutes for water or medicine, comes back to find their turn gone — “Why did they go in before me?”',
      },
      fixTitle: {
        ar: 'تنبيه ذكي قبل الدور بـ 10 دقائق',
        fr: 'Une alerte intelligente 10 minutes avant le tour',
        en: 'A smart alert 10 minutes before the turn',
      },
      fixText: {
        ar: 'يصله تنبيه صوتي وإشعار واضح على هاتفه قبل دوره بعشر دقائق، ثم نداء مباشر: «دورك الآن — تفضل إلى قاعة الفحص».',
        fr: 'Dix minutes avant son tour, il reçoit une alerte sonore et une notification claire, puis un appel direct : « C’est votre tour — entrez en salle d’examen ».',
        en: 'Ten minutes before their turn they get a sound alert and a clear notification, then a direct call: “Your turn now — please come in.”',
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
    gradient: 'from-sky-600 to-blue-700',
    gradientSoft: 'from-sky-400/20 to-blue-500/10',
    softBg: 'bg-sky-50 dark:bg-sky-950/40',
    text: 'text-sky-700 dark:text-sky-400',
    ring: 'ring-sky-500/30',
    shadow: 'shadow-sky-500/30',
    border: 'border-sky-200/70 dark:border-sky-800/40',
    chipBg: 'bg-sky-100 dark:bg-sky-900/40',
  },
  heroTitle: {
    ar: 'لكل مصلحة طابورها المنظم… في شاشة واحدة وتطبيق واحد',
    fr: 'Chaque service a sa file organisée… sur un seul écran et dans une seule appli',
    en: 'Every department gets its own tidy queue… on one screen, in one app',
  },
  heroSubtitle: {
    ar: 'افصل بين المخبر، الأشعة، التلقيح، والاستشارات الطبية تلقائياً، وانهِ التكدس أمام مكتب الاستقبال.',
    fr: 'Séparez automatiquement labo, imagerie, vaccination et consultations médicales, et en finissez avec la foule devant l’accueil.',
    en: 'Automatically separate lab, imaging, vaccination and consultations — and end the pile-up at your front desk.',
  },
  pains: [
    {
      title: { ar: 'فصل المصالح', fr: 'Des services bien séparés', en: 'Separate departments' },
      text: {
        ar: 'طابور مستقل لكل قسم طبي',
        fr: 'Une file indépendante pour chaque service médical',
        en: 'An independent queue for every medical department',
      },
    },
    {
      title: { ar: 'تحويل رقمي', fr: 'Transfert numérique', en: 'Digital hand-off' },
      text: {
        ar: 'من الطبيب إلى المخبر أو الأشعة',
        fr: 'Du médecin vers le labo ou l’imagerie',
        en: 'From the doctor to the lab or imaging',
      },
    },
    {
      title: { ar: 'لوحة متابعة', fr: 'Tableau de suivi', en: 'A live dashboard' },
      text: {
        ar: 'رؤية حية لكل مصلحة لحظياً',
        fr: 'Vue en direct de chaque service, à la seconde',
        en: 'A live view of every department, second by second',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'طوابير متعددة المصالح', fr: 'Des files multi-services', en: 'Multi-department queues' },
      text: {
        ar: 'أنشئ طابوراً مستقلاً للمخبر، الأشعة، الاستشارات، وقسم التمريض من حساب واحد.',
        fr: 'Créez une file indépendante pour le labo, l’imagerie, les consultations et le soin infirmier, depuis un seul compte.',
        en: 'Create separate queues for lab, imaging, consultations and nursing — all from one account.',
      },
    },
    {
      title: { ar: 'تحويل التذكرة بين الأقسام', fr: 'Transfert du ticket entre services', en: 'Ticket transfer between departments' },
      text: {
        ar: 'نقل المريض من الاستشارة إلى المخبر أو الدفع بضغطة زر دون إعادة التسجيل.',
        fr: 'Envoyez le patient de la consultation vers le labo ou la caisse en un clic, sans réinscription.',
        en: 'Move a patient from consultation to lab or payment in one tap — no re-registration.',
      },
    },
    {
      title: { ar: 'شاشات عرض ملونة لكل قسم', fr: 'Des écrans codés couleur pour chaque service', en: 'Color-coded screens per department' },
      text: {
        ar: 'رموز واضحة (A للمخبر، B للأشعة، C للاستشارة) سهلة القراءة للجميع.',
        fr: 'Des codes clairs (A labo, B imagerie, C consultation), lisibles par tous.',
        en: 'Clear codes (A for lab, B for imaging, C for consultation) that everyone can read.',
      },
    },
    {
      title: { ar: 'صلاحيات مخصصة لكل عون', fr: 'Des droits sur mesure pour chaque agent', en: 'Custom permissions per staff member' },
      text: {
        ar: 'لكل طبيب ومخبري وموظفة استقبال واجهة خاصة تقتصر على مصلحته فقط.',
        fr: 'Chaque médecin, technicien de labo ou hôtesse d’accueil dispose d’une interface limitée à son propre service.',
        en: 'Each doctor, lab tech and receptionist gets an interface scoped to their own service.',
      },
    },
    {
      title: { ar: 'حجز عن بُعد وتذاكر فورية', fr: 'Réservation à distance et tickets instantanés', en: 'Remote booking plus instant tickets' },
      text: {
        ar: 'يدعم المرضى الحاجزين عبر التطبيق والزوار القادمين مباشرة إلى العيادة.',
        fr: 'Prend en charge aussi bien les patients qui réservent via l’appli que les visiteurs qui arrivent directement à la clinique.',
        en: 'Serves patients booking through the app and walk-ins arriving at the clinic alike.',
      },
    },
    {
      title: { ar: 'متابعة الأداء وساعات الذروة', fr: 'Suivi des performances et des heures de pointe', en: 'Performance and peak-hour tracking' },
      text: {
        ar: 'إحصائيات يومية تساعد الإدارة على توزيع الأطباء والممرضين بكفاءة.',
        fr: 'Des statistiques quotidiennes aident la direction à répartir médecins et infirmiers efficacement.',
        en: 'Daily stats help management deploy doctors and nurses efficiently.',
      },
    },
  ],
  steps: [
    {
      title: { ar: 'أضف مصالح العيادة', fr: 'Ajoutez les services de la clinique', en: 'Add your clinic’s departments' },
      text: {
        ar: 'عرّف الأقسام (مخبر، أشعة، استشارات) وأضف حسابات الفريق.',
        fr: 'Définissez les services (labo, imagerie, consultations) et créez les comptes de l’équipe.',
        en: 'Define departments (lab, imaging, consultations) and add your team’s accounts.',
      },
    },
    {
      title: { ar: 'شغّل شاشة العرض وملصق QR', fr: 'Activez l’écran d’affichage et le QR', en: 'Set up the display screen and QR' },
      text: {
        ar: 'اربط أي شاشة تلفاز في القاعة لعرض الأدوار تلقائياً.',
        fr: 'Reliez n’importe quel écran TV de la salle pour afficher les tours automatiquement.',
        en: 'Connect any hall TV to display called turns automatically.',
      },
    },
    {
      title: { ar: 'اربط مسار المريض بالكامل', fr: 'Connectez tout le parcours du patient', en: 'Connect the full patient journey' },
      text: {
        ar: 'تابع تدفق المرضى بسلاسة من الدخول حتى المغادرة.',
        fr: 'Suivez le flux des patients sans accroc, de l’entrée à la sortie.',
        en: 'Track patient flow smoothly from arrival to departure.',
      },
    },
  ],
  funFact: {
    ar: 'أكثر من نصف الشكاوى في العيادات متعددة التخصصات لا تتعلق بجودة العلاج بل بسوء التوجيه والانتظار غير الواضح بين الأقسام.',
    fr: 'Plus de la moitié des réclamations dans les cliniques pluridisciplinaires ne portent pas sur la qualité des soins, mais sur la mauvaise orientation et l’attente confuse entre les services.',
    en: 'More than half of complaints at multi-specialty clinics aren’t about care quality — they’re about poor routing and unclear waits between departments.',
  },
  quote: {
    text: {
      ar: 'فصل طابور المخبر عن الأشعة والاستشارات أنهى الفوضى أمام الاستقبال، وأصبح المرضى يعرفون وجهتهم من اللحظة الأولى.',
      fr: 'Séparer la file du labo de celle de l’imagerie et des consultations a mis fin au chaos devant l’accueil : chaque patient connaît sa destination dès la première minute.',
      en: 'Splitting the lab queue from imaging and consultations ended the chaos at reception — patients know where they’re headed from minute one.',
    },
    author: { ar: 'مدير عيادة متعددة التخصصات — المسيلة', fr: 'Directeur de clinique pluridisciplinaire — M’Sila', en: 'Director, multi-specialty clinic — M’Sila' },
  },
  beforeAfter: {
    sectionTitle: {
      ar: 'قصة يوم واحد في العيادات متعددة الأقسام',
      fr: 'Une journée dans une clinique pluridisciplinaire',
      en: 'One day at a multi-department clinic',
    },
    problemBadge: BA_PROBLEM_BADGE,
    problemTitle: {
      ar: 'تكدس جميع المرضى أمام شباك واحد',
      fr: 'Tous les patients entassés devant un seul guichet',
      en: 'Every patient jammed at one counter',
    },
    problemText: {
      ar: 'مريض جاء للتحاليل، وآخر للأشعة، وثالث للاستشارة، والجميع يزاحم مكتب الاستقبال لسؤال الموظفة أين يقف وكيف يسجّل.',
      fr: 'Un patient venu pour les analyses, un autre pour la radiographie, un troisième pour la consultation — tous bousculent l’accueil pour savoir où se placer et comment s’inscrire.',
      en: 'One patient came for lab tests, another for X-rays, a third for a consultation — all crowding reception, asking where to stand and how to sign in.',
    },
    problemImg: '/landing/dz/clinics-before.jpg',
    fixBadge: BA_FIX_BADGE,
    fixTitle: {
      ar: 'توجيه فوري لكل مصلحة عبر QR',
      fr: 'Orientation immédiate vers chaque service via QR',
      en: 'Instant QR routing to every department',
    },
    fixText: {
      ar: 'يمسح المريض رمز QR عند المدخل أو يحجز مسبقاً، ويختار المصلحة المطلوبة (مخبر / أشعة / استشارة) فيحصل على تذكرته فوراً.',
      fr: 'Le patient scanne le QR à l’entrée (ou réserve à l’avance), choisit son service — labo, imagerie ou consultation — et obtient son ticket sur-le-champ.',
      en: 'The patient scans the QR at the door or books ahead, picks their service (lab / imaging / consultation) and gets a ticket instantly.',
    },
    fixImg: '/landing/dz/clinics-after.jpg',
    storyVideo: '/landing/dz/gifs/clinics-story.mp4',
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: {
        ar: 'تكدس جميع المرضى أمام شباك واحد',
        fr: 'Tous les patients entassés devant un seul guichet',
        en: 'Every patient jammed at one counter',
      },
      issueText: {
        ar: 'مريض جاء للتحاليل، وآخر للأشعة، وثالث للاستشارة، والجميع يزاحم مكتب الاستقبال لسؤال الموظفة أين يقف وكيف يسجّل.',
        fr: 'Un patient venu pour les analyses, un autre pour la radiographie, un troisième pour la consultation — tous bousculent l’accueil pour savoir où se placer et comment s’inscrire.',
        en: 'One patient came for lab tests, another for X-rays, a third for a consultation — all crowding reception, asking where to stand and how to sign in.',
      },
      fixTitle: {
        ar: 'توجيه فوري لكل مصلحة عبر QR',
        fr: 'Orientation immédiate vers chaque service via QR',
        en: 'Instant QR routing to every department',
      },
      fixText: {
        ar: 'يمسح المريض رمز QR عند المدخل أو يحجز مسبقاً، ويختار المصلحة المطلوبة (مخبر / أشعة / استشارة) فيحصل على تذكرته فوراً.',
        fr: 'Le patient scanne le QR à l’entrée (ou réserve à l’avance), choisit son service — labo, imagerie ou consultation — et obtient son ticket sur-le-champ.',
        en: 'The patient scans the QR at the door or books ahead, picks their service (lab / imaging / consultation) and gets a ticket instantly.',
      },
      issueImage: scenarioImg('clinics', 1, 'issue'),
      fixImage: scenarioImg('clinics', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: {
        ar: 'العودة لطابور جديد من الصفر',
        fr: 'Se réinscrire dans une nouvelle file à zéro',
        en: 'Re-queueing from scratch',
      },
      issueText: {
        ar: 'بعد إنهاء الفحص يطلب الطبيب تحليلاً أو أشعة، فيضطر المريض للنزول والوقوف في طابور جديد دون أن يعرف كم سينتظر.',
        fr: 'Après la consultation, le médecin prescrit analyses ou radiographie : le patient redescend et se remet dans une nouvelle file sans savoir combien de temps il attendra.',
        en: 'After the exam the doctor orders labs or imaging — the patient heads down and joins a brand-new queue with no idea how long it will take.',
      },
      fixTitle: {
        ar: 'تحويل رقمي سلس بين المصالح',
        fr: 'Un transfert numérique fluide entre les services',
        en: 'A smooth digital hand-off between departments',
      },
      fixText: {
        ar: 'يحوّل الطبيب أو الاستقبال تذكرة المريض مباشرة إلى المخبر أو الأشعة فتظهر على الشاشة (A-04، B-12، C-07) وعلى هاتفه فوراً.',
        fr: 'Le médecin ou l’accueil transfère le ticket directement vers le labo ou l’imagerie : il apparaît sur l’écran (A-04, B-12, C-07) et sur le téléphone du patient aussitôt.',
        en: 'The doctor or reception transfers the ticket straight to the lab or imaging — it shows on screen (A-04, B-12, C-07) and on the patient’s phone instantly.',
      },
      issueImage: scenarioImg('clinics', 2, 'issue'),
      fixImage: scenarioImg('clinics', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: {
        ar: 'لا رؤية واضحة لمناطق الاختناق',
        fr: 'Aucune visibilité sur les points de saturation',
        en: 'No clear view of the bottlenecks',
      },
      issueText: {
        ar: 'إدارة المصحة لا تملك أرقاماً دقيقة حول القسم الأكثر ضغطاً أو ساعات الذروة لتدعيم الطاقم الطبي.',
        fr: 'La direction de la clinique n’a aucun chiffre précis sur le service le plus sollicité ni sur les heures de pointe pour renforcer l’équipe médicale.',
        en: 'Clinic management has no precise numbers on which department is slammed or when peaks hit — so staffing stays a guess.',
      },
      fixTitle: {
        ar: 'تقارير دقيقة لكل مصلحة',
        fr: 'Des rapports précis pour chaque service',
        en: 'Accurate reports for every department',
      },
      fixText: {
        ar: 'لوحة قيادة حية تعرض متوسط وقت الانتظار وعدد المرضى المعالجين في كل قسم لاتخاذ قرارات تشغيلية سريعة.',
        fr: 'Un tableau de bord en direct affiche l’attente moyenne et le nombre de patients traités par service, pour décider vite et juste.',
        en: 'A live dashboard shows average wait and patients served per department, so operational decisions get made fast.',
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
  name: { ar: 'مكاتب المحاماة', fr: 'Cabinets d’avocats', en: 'Law offices' },
  menuHint: { ar: 'موكلون يحضرون في موعدهم', fr: 'Des clients ponctuels', en: 'Clients who arrive on time' },
  entityName: { ar: 'مكتبك', fr: 'Votre cabinet', en: 'Your office' },
  accent: {
    gradient: 'from-slate-700 to-slate-900',
    gradientSoft: 'from-slate-400/20 to-slate-600/10',
    softBg: 'bg-slate-100 dark:bg-slate-900/40',
    text: 'text-slate-700 dark:text-slate-300',
    ring: 'ring-slate-600/30',
    shadow: 'shadow-slate-700/30',
    border: 'border-slate-300/70 dark:border-slate-700/40',
    chipBg: 'bg-slate-200 dark:bg-slate-800/40',
  },
  heroTitle: {
    ar: 'وقتك للجلسات والملفات… وليس لترتيب مواعيد الموكلين',
    fr: 'Votre temps pour les audiences et les dossiers… pas pour caler les rendez-vous des clients',
    en: 'Your time goes to hearings and case files… not to scheduling clients',
  },
  heroSubtitle: {
    ar: 'اجعل كل موكل يصل إلى مكتبك في وقته بالضبط، بوقار واحترافية تليق بمهنة المحاماة، دون رنين هاتف لا يتوقف.',
    fr: 'Faites arriver chaque client à votre cabinet à l’heure exacte, avec le calme et le professionnalisme dignes de la profession — sans téléphone qui sonne sans arrêt.',
    en: 'Have every client reach your office at exactly the right time, with the composure the legal profession deserves — and no phone ringing off the hook.',
  },
  pains: [
    {
      title: { ar: 'سرية تامة', fr: 'Confidentialité totale', en: 'Full confidentiality' },
      text: {
        ar: 'استقبال فردي بلا تكدس في الممر',
        fr: 'Un accueil individuel, sans attroupement dans le couloir',
        en: 'One-at-a-time reception, no corridor crowding',
      },
    },
    {
      title: { ar: 'مرونة المحكمة', fr: 'La souplesse du tribunal', en: 'Court-day flexibility' },
      text: {
        ar: 'تحديث فوري عند تأخر الجلسات',
        fr: 'Mise à jour instantanée quand l’audience traîne en longueur',
        en: 'Instant updates when hearings run late',
      },
    },
    {
      title: { ar: 'هدوء المكتب', fr: 'Le calme du cabinet', en: 'A quiet office' },
      text: {
        ar: 'تقليل مكالمات «هل الأستاذ موجود؟»',
        fr: 'Moins d’appels « Maître est-il là ? »',
        en: 'Fewer “Is the lawyer in?” calls',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'مصطلحات قانونية ملائمة', fr: 'Un vocabulaire juridique approprié', en: 'Fitting legal vocabulary' },
      text: {
        ar: 'تخصيص الواجهة بعبارات «موكل» و«استشارة» و«مكتب» بما يناسب وقار المهنة.',
        fr: 'L’interface emploie « client », « consultation » et « cabinet », à la hauteur de la dignité de la profession.',
        en: 'The UI uses “client”, “consultation” and “office” — befitting the profession’s gravity.',
      },
    },
    {
      title: { ar: 'تعديل الجدول من المحكمة', fr: 'Modifiez le planning depuis le tribunal', en: 'Reschedule from the courthouse' },
      text: {
        ar: 'أجّل المواعيد أو أوقف الاستقبال مؤقتاً من هاتفك مع إشعار تلقائي فوري للموكلين.',
        fr: 'Reportez les rendez-vous ou suspendez l’accueil depuis votre téléphone, avec notification automatique immédiate aux clients.',
        en: 'Delay appointments or pause reception from your phone — clients get an automatic, instant notification.',
      },
    },
    {
      title: { ar: 'فصل الاستشارات عن متابعة الملفات', fr: 'Séparez consultations et suivi de dossiers', en: 'Separate consultations from file follow-ups' },
      text: {
        ar: 'خصص مساراً سريعاً لتسليم الوثائق وآخر للاستشارات القانونية المطولة.',
        fr: 'Réservez un circuit rapide pour la remise de documents et un autre pour les consultations juridiques longues.',
        en: 'A fast track for document drop-offs, a separate one for longer legal consultations.',
      },
    },
    {
      title: { ar: 'تذكير تلقائي قبل الموعد', fr: 'Un rappel automatique avant le rendez-vous', en: 'Automatic pre-appointment reminders' },
      text: {
        ar: 'يصل الموكل إشعار لتذكيره بالموعد وإحضار وثائق ملفه كاملة.',
        fr: 'Le client reçoit une notification qui lui rappelle le rendez-vous et les pièces complètes de son dossier.',
        en: 'Clients get a reminder about the appointment — and to bring every document in their file.',
      },
    },
    {
      title: { ar: 'حماية خصوصية الموكلين', fr: 'Protégez la confidentialité des clients', en: 'Protecting client privacy' },
      text: {
        ar: 'لا تُعرض أسماء الموكلين علناً، بل أرقام تذاكر سرية تحفظ خصوصية كل قضية.',
        fr: 'Aucun nom affiché en public : des numéros de tickets confidentiels préservent la discrétion de chaque affaire.',
        en: 'No names shown publicly — confidential ticket numbers keep every case discreet.',
      },
    },
    {
      title: { ar: 'سجل منظم للزيارات اليومية', fr: 'Un registre ordonné des visites du jour', en: 'An organized daily visit log' },
      text: {
        ar: 'توثيق واضح لعدد الاستشارات والمواعيد دون دفاتر ورقية مبعثرة.',
        fr: 'Un suivi clair du nombre de consultations et de rendez-vous, sans carnets papier éparpillés.',
        en: 'A clear record of consultations and appointments — no scattered paper notebooks.',
      },
    },
  ],
  steps: [
    {
      title: { ar: 'حدد أوقات الاستقبال', fr: 'Fixez vos horaires d’accueil', en: 'Set your reception hours' },
      text: {
        ar: 'اضبط أيام وساعات الاستقبال التي تلي جلساتك القضائية.',
        fr: 'Ajustez jours et heures d’accueil autour de vos audiences.',
        en: 'Fit reception days and hours around your court hearings.',
      },
    },
    {
      title: { ar: 'شارك رابط مكتبك', fr: 'Partagez le lien de votre cabinet', en: 'Share your office link' },
      text: {
        ar: 'أضفه على بطاقة الزيارة وملفك المهني وباب المكتب.',
        fr: 'Ajoutez-le sur votre carte de visite, votre profil professionnel et la porte du cabinet.',
        en: 'Add it to your business card, professional profile and office door.',
      },
    },
    {
      title: { ar: 'استقبل موكليك بانضباط', fr: 'Recevez vos clients avec rigueur', en: 'Receive clients with discipline' },
      text: {
        ar: 'أدر مواعيدك بمرونة كاملة من الهاتف أو مكتب السكرتارية.',
        fr: 'Gérez vos rendez-vous en toute souplesse, depuis le téléphone ou le secrétariat.',
        en: 'Manage appointments with full flexibility from your phone or the secretary’s desk.',
      },
    },
  ],
  funFact: {
    ar: 'احترام وقت الموكل وخصوصية استقباله هو أول رسالة ثقة يرسلها مكتب المحاماة قبل حتى فتح ملف القضية.',
    fr: 'Respecter le temps du client et la discrétion de son accueil est le premier message de confiance qu’envoie un cabinet d’avocats, avant même d’ouvrir le dossier.',
    en: 'Respecting a client’s time and privacy is the first message of trust a law office sends — before the case file is even opened.',
  },
  quote: {
    text: {
      ar: 'لأول مرة يدخل الموكل إلى مكتبي في الوقت المحدد بالضبط ويقول لي: تنظيم رائع يا أستاذ.',
      fr: 'Pour la première fois, un client entre à mon bureau exactement à l’heure et me dit : « Super organisation, Maître ».',
      en: 'For the first time a client walked into my office at exactly the agreed time and said: “Great organization, counselor.”',
    },
    author: { ar: 'محامٍ معتمد — مجلس قضاء المسيلة', fr: 'Avocat agréé — cour de M’Sila', en: 'Licensed attorney — M’Sila district court' },
  },
  beforeAfter: {
    sectionTitle: {
      ar: 'قصة يوم واحد في مكاتب المحاماة',
      fr: 'Une journée dans un cabinet d’avocats',
      en: 'One day at a law office',
    },
    problemBadge: BA_PROBLEM_BADGE,
    problemTitle: {
      ar: 'الهاتف لا يتوقف والملفات متراكمة',
      fr: 'Le téléphone ne s’arrête pas et les dossiers s’entassent',
      en: 'The phone never stops and files pile up',
    },
    problemText: {
      ar: 'موكلون يتصلون طوال اليوم: «الأستاذ راهو في المكتب؟ نجي دوكا ولا العشية؟»، فتنشغل السكرتارية بالرد بدل تجهيز الملفات.',
      fr: 'Des clients appellent toute la journée : « Maître est au cabinet ? J’arrive maintenant ou ce soir ? » — et la secrétaire passe son temps à répondre au lieu de préparer les dossiers.',
      en: 'Clients call all day: “Is the lawyer in? Should I come now or tonight?” — the secretary spends her time answering instead of preparing files.',
    },
    problemImg: '/landing/dz/lawyers-before.jpg',
    fixBadge: BA_FIX_BADGE,
    fixTitle: {
      ar: 'حجز استشارة رقمي بدون مكالمة واحدة',
      fr: 'Une prise de rendez-vous numérique, sans un seul appel',
      en: 'Digital consultation booking, zero phone calls',
    },
    fixText: {
      ar: 'يطلع الموكل على ساعات الاستقبال المتاحة عبر رابط مكتبك، ويحجز موعده في ثوانٍ مع تأكيد فوري.',
      fr: 'Le client consulte vos horaires d’accueil via le lien de votre cabinet et réserve son créneau en quelques secondes, confirmation immédiate.',
      en: 'Clients see your open reception hours through your office link and book a slot in seconds, with instant confirmation.',
    },
    fixImg: '/landing/dz/lawyers-after.jpg',
    storyVideo: '/landing/dz/gifs/lawyers-story.mp4',
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: {
        ar: 'الهاتف لا يتوقف والملفات متراكمة',
        fr: 'Le téléphone ne s’arrête pas et les dossiers s’entassent',
        en: 'The phone never stops and files pile up',
      },
      issueText: {
        ar: 'موكلون يتصلون طوال اليوم: «الأستاذ راهو في المكتب؟ نجي دوكا ولا العشية؟»، فتنشغل السكرتارية بالرد بدل تجهيز الملفات.',
        fr: 'Des clients appellent toute la journée : « Maître est au cabinet ? J’arrive maintenant ou ce soir ? » — et la secrétaire passe son temps à répondre au lieu de préparer les dossiers.',
        en: 'Clients call all day: “Is the lawyer in? Should I come now or tonight?” — the secretary spends her time answering instead of preparing files.',
      },
      fixTitle: {
        ar: 'حجز استشارة رقمي بدون مكالمة واحدة',
        fr: 'Une prise de rendez-vous numérique, sans un seul appel',
        en: 'Digital consultation booking, zero phone calls',
      },
      fixText: {
        ar: 'يطلع الموكل على ساعات الاستقبال المتاحة عبر رابط مكتبك، ويحجز موعده في ثوانٍ مع تأكيد فوري.',
        fr: 'Le client consulte vos horaires d’accueil via le lien de votre cabinet et réserve son créneau en quelques secondes, confirmation immédiate.',
        en: 'Clients see your open reception hours through your office link and book a slot in seconds, with instant confirmation.',
      },
      issueImage: scenarioImg('lawyers', 1, 'issue'),
      fixImage: scenarioImg('lawyers', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: {
        ar: 'تأخر الجلسة يربك كل مواعيد المساء',
        fr: 'Une audience qui décale tous les rendez-vous du soir',
        en: 'A late hearing wrecks the whole evening’s schedule',
      },
      issueText: {
        ar: 'تطول جلسة المحكمة ساعة إضافية، فيتكدس أربعة موكلين متوترين في ممر المكتب الضيق ويضيع وقتهم.',
        fr: 'L’audience dure une heure de plus : quatre clients anxieux s’entassent dans le couloir étroit du cabinet et perdent leur temps.',
        en: 'The hearing runs an extra hour — four anxious clients pile into the narrow office corridor, wasting their day.',
      },
      fixTitle: {
        ar: 'تأجيل جماعي من هاتفك بنقرة واحدة',
        fr: 'Un report collectif depuis votre téléphone, en un clic',
        en: 'One-tap group rescheduling from your phone',
      },
      fixText: {
        ar: 'بمجرد خروجك من المحكمة، تؤخر الجدول 30 دقيقة فيتلقى كل موكل إشعاراً فورياً بالموعد الجديد قبل مغادرة بيته.',
        fr: 'Dès que vous sortez du tribunal, décalez le planning de 30 minutes : chaque client reçoit une notification immédiate avec le nouveau créneau avant même de quitter chez lui.',
        en: 'The moment you leave court, push the schedule 30 minutes — every client gets an instant notification with the new slot before even leaving home.',
      },
      issueImage: scenarioImg('lawyers', 2, 'issue'),
      fixImage: scenarioImg('lawyers', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: {
        ar: 'مقاطعات محرجة أثناء دراسة القضايا',
        fr: 'Des interruptions gênantes pendant l’étude des dossiers',
        en: 'Awkward interruptions during case review',
      },
      issueText: {
        ar: 'دخول موكل على موكل آخر أو تكدس أشخاص يسمعون تفاصيل قضايا حساسة في ممر ضيق.',
        fr: 'Un client entre pendant que vous en recevez un autre, ou des gens s’entassent et entendent des détails sensibles dans un couloir étroit.',
        en: 'One client walks in on another, or people crowd the narrow corridor overhearing sensitive case details.',
      },
      fixTitle: {
        ar: 'استقبال هادئ يحفظ هيبة المكتب وسريته',
        fr: 'Un accueil paisible qui préserve le prestige et la discrétion du cabinet',
        en: 'A calm reception that protects your office’s dignity and privacy',
      },
      fixText: {
        ar: 'يدخل كل موكل في موعده المحدد بملفه جاهزاً، في جو مهني يعزز الثقة من الدقيقة الأولى.',
        fr: 'Chaque client entre à son créneau, dossier prêt, dans une atmosphère professionnelle qui inspire confiance dès la première minute.',
        en: 'Each client enters at their appointed time with their file ready, in a professional setting that builds trust from the first minute.',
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
    gradient: 'from-amber-500 to-orange-600',
    gradientSoft: 'from-amber-400/20 to-orange-500/10',
    softBg: 'bg-amber-50 dark:bg-amber-950/40',
    text: 'text-amber-700 dark:text-amber-400',
    ring: 'ring-amber-500/30',
    shadow: 'shadow-amber-500/30',
    border: 'border-amber-200/70 dark:border-amber-800/40',
    chipBg: 'bg-amber-100 dark:bg-amber-900/40',
  },
  heroTitle: {
    ar: 'كرسيك ديما عامر… ومحلّك بلا زحمة ولا انتظار',
    fr: 'Votre fauteuil toujours occupé… un salon sans bousculade ni attente',
    en: 'Your chair always busy… a shop with no crush and no waiting',
  },
  heroSubtitle: {
    ar: 'بدل ما يطلّ الزبون من الباب ويمشي كي يشوف الغاشي، يحجز دوره في بلاصتي ويجيك نيشان كي يفرغ الكرسي.',
    fr: 'Au lieu de jeter un œil à la foule et de filer chez un concurrent, le client réserve son tour sur BLASTI et arrive pile quand le fauteuil se libère.',
    en: 'Instead of peeking in, seeing the crowd and walking off to another barber, the client books their turn on BLASTI and shows up right as the chair frees up.',
  },
  pains: [
    {
      title: { ar: 'لا خسارة للزبائن', fr: 'Zéro client perdu', en: 'No more lost customers' },
      text: {
        ar: 'الزبون يحجز دوره بدل أن يرحل',
        fr: 'Le client réserve son tour au lieu de déguer',
        en: 'Clients book a turn instead of walking away',
      },
    },
    {
      title: { ar: 'تركيز كامل', fr: 'Concentration totale', en: 'Full focus' },
      text: {
        ar: 'توقف عن الرد على «شحال مازال؟»',
        fr: 'Ne répondez plus sans cesse à « Chhal mazal ? » (encore combien de temps ?)',
        en: 'Stop answering “how long left?” all day',
      },
    },
    {
      title: { ar: 'كرسي ممتلئ دائماً', fr: 'Un fauteuil toujours occupé', en: 'A chair that never sits empty' },
      text: {
        ar: 'تعويض فوري عند اعتذار أي زبون',
        fr: 'Remplacement immédiat dès qu’un client se désiste',
        en: 'Instant backfill whenever a client cancels',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'اختيار الحلاق المفضل', fr: 'Choisir son coiffeur préféré', en: 'Pick your favorite barber' },
      text: {
        ar: 'لكل حلاق في الصالون طابوره المستقل حتى يحجز كل زبون عند حلاقه المعتاد.',
        fr: 'Chaque coiffeur du salon a sa file propre, pour que chaque client réserve chez son habituel.',
        en: 'Every barber in the shop gets their own queue so each client books with their usual one.',
      },
    },
    {
      title: { ar: 'حساب المدة حسب الخدمة', fr: 'Une durée calculée selon le service', en: 'Timing per service' },
      text: {
        ar: 'حلاقة شعر فقط (20 د) أو شعر + لحية (35 د) لتقدير وقت دقيق لكل زبون.',
        fr: 'Coupe seule (20 min) ou coupe + barbe (35 min) pour une estimation précise pour chaque client.',
        en: 'Hair only (20 min) or hair + beard (35 min) for a precise estimate per client.',
      },
    },
    {
      title: { ar: 'ملصق QR على واجهة المحل', fr: 'Un sticker QR sur la façade du salon', en: 'A QR on the shopfront' },
      text: {
        ar: 'حتى الزبون المار بالشارع يمسح الرمز، يأخذ رقمه، ويقضي مشاويره حتى يحين دوره.',
        fr: 'Même le passant scanne le code, prend son numéro et boucle ses courses jusqu’à ce que son tour arrive.',
        en: 'Even passers-by scan the code, grab a number and run their errands until their turn comes up.',
      },
    },
    {
      title: { ar: 'تنبيه قبل الدور بـ 10 دقائق', fr: 'Une alerte 10 minutes avant le tour', en: 'A 10-minute pre-turn alert' },
      text: {
        ar: 'يصل الزبون جاهزاً على الباب بمجرد أن تنهي تنظيف الكرسي.',
        fr: 'Le client arrive prêt à la porte juste au moment où vous terminez de nettoyer le fauteuil.',
        en: 'The client shows up at the door just as you finish cleaning the chair.',
      },
    },
    {
      title: { ar: 'تنظيم مواسم الذروة والأعياد', fr: 'Maîtrisez les pics et les fêtes', en: 'Peak seasons and holidays, under control' },
      text: {
        ar: 'وداعاً للفوضى والسهر العشوائي ليلة العيد؛ تحكّم في عدد التذاكر اليومية بدقة.',
        fr: 'Fini le chaos et la nuit blanche de la veille de l’Aïd : contrôlez précisément le nombre de tickets par jour.',
        en: 'Goodbye to Eid-eve chaos and all-nighters; control the daily ticket count precisely.',
      },
    },
    {
      title: { ar: 'إضافة زبائن الحي يدوياً', fr: 'Ajoutez les clients du quartier à la main', en: 'Add walk-ins manually' },
      text: {
        ar: 'سجّل أي زبون يدخل بلا هاتف في ثانية واحدة ليحافظ الطابور على عدالته.',
        fr: 'Inscrivez en une seconde tout client sans smartphone pour garder une file équitable.',
        en: 'Log any phone-less walk-in in a second to keep the queue fair.',
      },
    },
  ],
  steps: [
    {
      title: { ar: 'أضف حلاقي الصالون والخدمات', fr: 'Ajoutez vos coiffeurs et vos services', en: 'Add your barbers and services' },
      text: {
        ar: 'حدد الكراسي والخدمات والمدة المتوسطة لكل خدمة.',
        fr: 'Définissez les fauteuils, les services et la durée moyenne de chacun.',
        en: 'Set chairs, services and the average duration of each.',
      },
    },
    {
      title: { ar: 'علّق ملصق QR على الباب والمرآة', fr: 'Collez le QR sur la porte et le miroir', en: 'Hang the QR on the door and mirror' },
      text: {
        ar: 'وشارك رابط الحجز في حسابك على إنستغرام وتيك توك.',
        fr: 'Et partagez le lien de réservation sur votre Instagram et TikTok.',
        en: 'And share the booking link on your Instagram and TikTok.',
      },
    },
    {
      title: { ar: 'احلق براحة بال واملأ كراسيك', fr: 'Coupez l’esprit tranquille et gardez les fauteuils pleins', en: 'Cut in peace and keep chairs full' },
      text: {
        ar: 'اضغط «الزبون التالي» ليدخل الزبون القادم في اللحظة المناسبة.',
        fr: 'Appuyez sur « client suivant » : le prochain entre au moment idéal.',
        en: 'Tap “next client” — the next one walks in at exactly the right moment.',
      },
    },
  ],
  funFact: {
    ar: 'في صالونات الحلاقة الشعبية، يتراجع معظم الزبائن عند رؤية أكثر من 4 أشخاص ينتظرون؛ الحجز عن بُعد يحوّل هؤلاء الزبائن إلى دخل مضمون.',
    fr: 'Dans les salons populaires, la plupart des clients font demi-tour dès qu’ils voient plus de 4 personnes attendre : la réservation à distance transforme ces clients en revenu garanti.',
    en: 'In neighborhood barbershops, most customers turn away after spotting more than 4 people waiting; remote booking turns those very customers into guaranteed income.',
  },
  quote: {
    text: {
      ar: 'المحل ولّى منظم وهادئ، والزبائن ولاو يجيو في وقتهم نيشان بلا ما يضيّعو ساعتين فوق الكراسي.',
      fr: 'Le salon est devenu organisé et calme, les clients arrivent à leur heure pile, sans passer deux heures sur les chaises.',
      en: 'The shop is now organized and calm; clients come right on time instead of killing two hours on the benches.',
    },
    author: { ar: 'صاحب صالون حلاقة رجالي — المسيلة وسط', fr: 'Patron d’un salon de coiffure pour hommes — centre de M’Sila', en: 'Owner, men’s barbershop — downtown M’Sila' },
  },
  beforeAfter: {
    sectionTitle: {
      ar: 'قصة يوم واحد في الحلاقة والصالونات',
      fr: 'Une journée au salon de coiffure',
      en: 'One day at the barbershop',
    },
    problemBadge: BA_PROBLEM_BADGE,
    problemTitle: {
      ar: 'الزبون يطلّ من الباب الزجاجي ويهرب',
      fr: 'Le client jette un œil par la vitre et déguerpit',
      en: 'The client peeks through the glass door and bolts',
    },
    problemText: {
      ar: 'سبعة شباب جالسون ينتظرون بملل، وزبون جديد يفتح الباب ويرى الازدحام فينسحب مباشرة إلى حلاق آخر وتخسر زبوناً جاهزاً.',
      fr: 'Sept jeunes attendent en s’ennuyant ; un nouveau client ouvre la porte, voit la foule et bascule aussitôt chez un autre coiffeur — un client prêt à payer perdu.',
      en: 'Seven guys sit around bored; a new client opens the door, sees the crowd and immediately heads to another barber — a ready-to-pay customer lost.',
    },
    problemImg: '/landing/dz/barbers-before.jpg',
    fixBadge: BA_FIX_BADGE,
    fixTitle: {
      ar: 'يثبّت دوره من المقهى ويأتيك في وقته',
      fr: 'Il réserve depuis le café et arrive à son heure',
      en: 'He locks in his turn from the café and shows up on time',
    },
    fixText: {
      ar: 'يرى الزبون من هاتفه أن أمامه 3 أشخاص فقط، فيحجز دوره ويكمل جلسته مع أصدقائه بدل أن يذهب لمنافسك.',
      fr: 'Depuis son téléphone, le client voit qu’il n’y a que trois personnes devant lui : il réserve son tour et continue de papoter avec ses amis au lieu d’aller chez votre concurrent.',
      en: 'From his phone the client sees just 3 people ahead, books his turn and keeps hanging out with his friends instead of going to your competitor.',
    },
    fixImg: '/landing/dz/barbers-after.jpg',
    storyVideo: '/landing/dz/gifs/barbers-story.mp4',
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: {
        ar: 'الزبون يطلّ من الباب الزجاجي ويهرب',
        fr: 'Le client jette un œil par la vitre et déguerpit',
        en: 'The client peeks through the glass door and bolts',
      },
      issueText: {
        ar: 'سبعة شباب جالسون ينتظرون بملل، وزبون جديد يفتح الباب ويرى الازدحام فينسحب مباشرة إلى حلاق آخر وتخسر زبوناً جاهزاً.',
        fr: 'Sept jeunes attendent en s’ennuyant ; un nouveau client ouvre la porte, voit la foule et bascule aussitôt chez un autre coiffeur — un client prêt à payer perdu.',
        en: 'Seven guys sit around bored; a new client opens the door, sees the crowd and immediately heads to another barber — a ready-to-pay customer lost.',
      },
      fixTitle: {
        ar: 'يثبّت دوره من المقهى ويأتيك في وقته',
        fr: 'Il réserve depuis le café et arrive à son heure',
        en: 'He locks in his turn from the café and shows up on time',
      },
      fixText: {
        ar: 'يرى الزبون من هاتفه أن أمامه 3 أشخاص فقط، فيحجز دوره ويكمل جلسته مع أصدقائه بدل أن يذهب لمنافسك.',
        fr: 'Depuis son téléphone, le client voit qu’il n’y a que trois personnes devant lui : il réserve son tour et continue de papoter avec ses amis au lieu d’aller chez votre concurrent.',
        en: 'From his phone the client sees just 3 people ahead, books his turn and keeps hanging out with his friends instead of going to your competitor.',
      },
      issueImage: scenarioImg('barbers', 1, 'issue'),
      fixImage: scenarioImg('barbers', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: {
        ar: '«شحال مازال عليا خويا؟» كل ربع ساعة',
        fr: '« Chhal mazal 3lia khoya ? » (encore combien ?) toutes les quinze minutes',
        en: '“How long left, bro?” every fifteen minutes',
      },
      issueText: {
        ar: 'تقطع تركيزك في «الديغرادي» لترد على المنتظرين أو على رسائل الهاتف، والمحل يضيق بالجلوس الطويل.',
        fr: 'Cela coupe votre concentration pendant le dégradé : vous répondez aux clients ou aux messages, et le salon étouffe sous l’attente prolongée.',
        en: 'It cuts your focus mid-fade — you keep answering waiting clients and phone messages while the shop suffocates.',
      },
      fixTitle: {
        ar: 'دخول مباشر إلى الكرسي دون انتظار',
        fr: 'Entrée directe au fauteuil, sans attendre',
        en: 'Straight to the chair, no waiting',
      },
      fixText: {
        ar: 'يختار الزبون حلاقه المفضّل ونوع الخدمة، ويعرف وقته بدقة على هاتفه، فيدخل الصالون ويجلس مباشرة على الكرسي.',
        fr: 'Le client choisit son coiffeur préféré et le type de service, connaît son heure précise sur son téléphone, puis entre au salon pour s’asseoir directement au fauteuil.',
        en: 'The client picks their favorite barber and service, sees their exact time on the phone, then walks in and sits straight down in the chair.',
      },
      issueImage: scenarioImg('barbers', 2, 'issue'),
      fixImage: scenarioImg('barbers', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: {
        ar: 'صباح فارغ وضغط خانق بعد العصر',
        fr: 'Un matin vide, une pression étouffante après le déjeuner',
        en: 'An empty morning, a suffocating crush after noon',
      },
      issueText: {
        ar: 'ساعات ميتة صباحاً وزحمة لا تُطاق مساءً، مع زبائن يحجزون بالهاتف ثم لا يحضرون.',
        fr: 'Des heures mortes le matin, une affluence insupportable l’après-midi, et des clients qui réservent par téléphone sans jamais se présenter.',
        en: 'Dead hours in the morning, unbearable crowds in the afternoon, and phone-bookers who never show up.',
      },
      fixTitle: {
        ar: 'توزيع ذكي وتأكيد تلقائي قبل الدور',
        fr: 'Répartition intelligente et confirmation automatique avant le tour',
        en: 'Smart spread and automatic pre-turn confirmation',
      },
      fixText: {
        ar: 'يؤكد الزبون حضوره قبل دوره، وإذا اعتذر ينتقل الدور فوراً للزبون التالي فلا يبقى كرسيك فارغاً دقيقة واحدة.',
        fr: 'Le client confirme sa présence avant son tour ; s’il s’excuse, le tour passe aussitôt au suivant — votre fauteuil ne reste jamais vide une seule minute.',
        en: 'Clients confirm attendance before their turn; if one bows out, the turn instantly moves to the next — your chair never sits idle for a minute.',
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
    gradient: 'from-teal-600 to-emerald-700',
    gradientSoft: 'from-teal-400/20 to-emerald-500/10',
    softBg: 'bg-teal-50 dark:bg-teal-950/40',
    text: 'text-teal-700 dark:text-teal-400',
    ring: 'ring-teal-500/30',
    shadow: 'shadow-teal-500/30',
    border: 'border-teal-200/70 dark:border-teal-800/40',
    chipBg: 'bg-teal-100 dark:bg-teal-900/40',
  },
  heroTitle: {
    ar: 'ماكينة التذاكر انتقلت إلى هاتف الزبون… بلا ورق وبلا وقوف',
    fr: 'La machine à tickets a déménagé dans le téléphone du client… sans papier et sans attente debout',
    en: 'The ticket machine moved into the client’s phone… no paper, no standing in line',
  },
  heroSubtitle: {
    ar: 'قلّص الازدحام داخل الوكالة، أرشد كل مواطن إلى الشباك الصحيح، وقدّم تجربة مصرفية عصرية تليق بعملائك.',
    fr: 'Réduisez l’affluence dans l’agence, orientez chaque citoyen vers le bon guichet et offrez une expérience bancaire moderne digne de vos clients.',
    en: 'Cut crowding inside the branch, guide every citizen to the right counter, and deliver a modern banking experience your customers deserve.',
  },
  pains: [
    {
      title: { ar: 'صفر ورق', fr: 'Zéro papier', en: 'Zero paper' },
      text: {
        ar: 'تذاكر رقمية لا تنفد ولا تتعطل',
        fr: 'Des tickets numériques qui ne s’épuisent ni ne se bloquent',
        en: 'Digital tickets that never run out or jam',
      },
    },
    {
      title: { ar: 'توجيه للشباك', fr: 'Orientation vers le bon guichet', en: 'Routed to the right counter' },
      text: {
        ar: 'فرز تلقائي حسب نوع المعاملة',
        fr: 'Tri automatique selon le type d’opération',
        en: 'Automatic sorting by transaction type',
      },
    },
    {
      title: { ar: 'تقارير الإدارة', fr: 'Rapports pour la direction', en: 'Management reports' },
      text: {
        ar: 'مراقبة سرعة الإنجاز في كل شباك',
        fr: 'Surveillance de la vitesse de traitement à chaque guichet',
        en: 'Monitor service speed at every counter',
      },
    },
  ],
  benefits: [
    {
      title: { ar: 'فرز تلقائي حسب نوع المعاملة', fr: 'Tri automatique par type d’opération', en: 'Auto-sorting by transaction type' },
      text: {
        ar: 'فصل معاملات السحب والإيداع عن فتح الحسابات والقروض والصرف الأجنبي.',
        fr: 'Séparez retraits et dépôts des ouvertures de compte, crédits et change.',
        en: 'Separate withdrawals and deposits from account openings, loans and foreign exchange.',
      },
    },
    {
      title: { ar: 'لا أعطال ولا تكاليف ورق', fr: 'Ni pannes ni coûts de papier', en: 'No breakdowns, no paper costs' },
      text: {
        ar: 'بديل رقمي كامل لماكينات التذاكر الورقية مع إمكانية العمل بوضع الكشك (Kiosk).',
        fr: 'Un remplaçant numérique complet des machines à tickets papier, avec un mode kiosque disponible.',
        en: 'A full digital replacement for paper ticket machines, with a kiosk mode available.',
      },
    },
    {
      title: { ar: 'توجيه ذكي بين الشبابيك', fr: 'Une orientation intelligente entre les guichets', en: 'Smart routing between counters' },
      text: {
        ar: 'تحويل فوري بين الشبابيك المتاحة لموازنة الضغط تلقائياً.',
        fr: 'Transfert instantané vers les guichets disponibles pour équilibrer la charge automatiquement.',
        en: 'Instant transfer across open counters to balance the load automatically.',
      },
    },
    {
      title: { ar: 'شاشة عرض مركزية ونداء صوتي', fr: 'Écran centralisé et appel vocal', en: 'Central display with voice call' },
      text: {
        ar: 'عرض واضح لرقم التذكرة ورقم الشباك (مثال: A024 — Guichet 02) بالعربية والفرنسية.',
        fr: 'Affichage net du numéro de ticket et du guichet (ex. : A024 — Guichet 02), en arabe et en français.',
        en: 'A clear display of ticket and counter (e.g. A024 — Guichet 02) in Arabic and French.',
      },
    },
    {
      title: { ar: 'إحصائيات الفروع والشبابيك', fr: 'Statistiques par agence et par guichet', en: 'Branch and counter statistics' },
      text: {
        ar: 'قياس متوسط زمن الانتظار ومدة الخدمة لكل عون ولكل نوع معاملة.',
        fr: 'Mesurez l’attente moyenne et la durée de service par agent et par type d’opération.',
        en: 'Measure average wait and service time per agent and per transaction type.',
      },
    },
    {
      title: { ar: 'أولوية كبار السن وذوي الهمم', fr: 'Priorité aux seniors et aux personnes à besoins spécifiques', en: 'Priority for seniors and people with special needs' },
      text: {
        ar: 'مسار مخصص يضمن خدمة سريعة ومحترمة للحالات ذات الأولوية.',
        fr: 'Un parcours dédié garantit un service rapide et respectueux pour les cas prioritaires.',
        en: 'A dedicated track guarantees fast, respectful service for priority cases.',
      },
    },
  ],
  steps: [
    {
      title: { ar: 'اضبط الخدمات والشبابيك', fr: 'Configurez services et guichets', en: 'Set up services and counters' },
      text: {
        ar: 'عرّف أنواع المعاملات واربط كل شباك بخدماته المختصة.',
        fr: 'Définissez les types d’opérations et liez chaque guichet à ses services.',
        en: 'Define transaction types and bind each counter to its services.',
      },
    },
    {
      title: { ar: 'ثبّت شاشة العرض وملصق QR', fr: 'Installez l’écran d’affichage et le QR', en: 'Install the display screen and QR' },
      text: {
        ar: 'امنح الزوار خيار الحجز من الهاتف أو من جهاز لوحي عند المدخل.',
        fr: 'Offrez aux visiteurs le choix : réserver depuis leur téléphone ou depuis une tablette à l’entrée.',
        en: 'Give visitors the choice: book from their phone or from a tablet at the entrance.',
      },
    },
    {
      title: { ar: 'راقب الأداء وحسّن الخدمة', fr: 'Suivez les performances et améliorez le service', en: 'Monitor performance, improve service' },
      text: {
        ar: 'تابع انسيابية القاعة ومؤشرات كل شباك في الوقت الحقيقي.',
        fr: 'Suivez la fluidité de la salle et les indicateurs de chaque guichet en temps réel.',
        en: 'Track hall flow and per-counter indicators in real time.',
      },
    },
  ],
  funFact: {
    ar: 'التحول نحو التذاكر الرقمية يلغي تكدس القاعات في أيام صب الأجور والمعاشات ويوفّر تكاليف صيانة أجهزة التذاكر الورقية.',
    fr: 'Passer aux tickets numériques supprime l’entassement des salles les jours de paie et de pensions, et économise les coûts de maintenance des machines à tickets papier.',
    en: 'Going digital with tickets eliminates hall crowding on pay and pension days and saves the maintenance costs of paper ticket machines.',
  },
  quote: {
    text: {
      ar: 'تراجع التوتر داخل قاعة الاستقبال بشكل ملحوظ في أيام الذروة، وأصبح كل زبون يتجه مباشرة إلى الشباك الصحيح.',
      fr: 'La tension dans la salle d’accueil a nettement reculé les jours de pointe, et chaque client se dirige désormais directement vers le bon guichet.',
      en: 'Tension in the reception hall has dropped noticeably on peak days, and every client now heads straight to the right counter.',
    },
    author: { ar: 'مدير وكالة مالية — الجزائر', fr: 'Directeur d’agence financière — Alger', en: 'Financial agency manager — Algiers' },
  },
  beforeAfter: {
    sectionTitle: {
      ar: 'قصة يوم واحد في البنوك والمالية',
      fr: 'Une journée à la banque',
      en: 'One day at the bank',
    },
    problemBadge: BA_PROBLEM_BADGE,
    problemTitle: {
      ar: 'ماكينة تذاكر معطلة وورق مبعثر على الأرض',
      fr: 'Machine à tickets en panne et papiers éparpillés au sol',
      en: 'A broken ticket machine and paper scattered on the floor',
    },
    problemText: {
      ar: 'ينفد ورق التذاكر في أيام الذروة، ويقف عشرات المواطنين في صف طويل لا يدرون أي شباك يخدم معاملتهم.',
      fr: 'Le papier des tickets manque les jours de pointe, et des dizaines de citoyens font la queue sans savoir quel guichet traite leur opération.',
      en: 'Ticket paper runs out on peak days while dozens of citizens stand in a long line with no idea which counter handles their transaction.',
    },
    problemImg: '/landing/dz/banks-before.jpg',
    fixBadge: BA_FIX_BADGE,
    fixTitle: {
      ar: 'تذكرة رقمية فورية موجّهة للشباك المختص',
      fr: 'Un ticket numérique instantané, orienté vers le guichet compétent',
      en: 'An instant digital ticket routed to the right counter',
    },
    fixText: {
      ar: 'يختار المواطن نوع المعاملة من هاتفه أو عبر مسح QR عند المدخل (سحب، إيداع، فتح حساب، صرف) ويحصل على رقمه فوراً.',
      fr: 'Le citoyen choisit le type d’opération depuis son téléphone ou via le QR à l’entrée — retrait, dépôt, ouverture de compte, change — et obtient son numéro aussitôt.',
      en: 'The citizen picks the transaction type from their phone or via the entry QR (withdrawal, deposit, account opening, exchange) and gets their number instantly.',
    },
    fixImg: '/landing/dz/banks-after.jpg',
    storyVideo: '/landing/dz/gifs/banks-story.mp4',
  },
  scenario: [
    {
      chapter: 1,
      issueTitle: {
        ar: 'ماكينة تذاكر معطلة وورق مبعثر على الأرض',
        fr: 'Machine à tickets en panne et papiers éparpillés au sol',
        en: 'A broken ticket machine and paper scattered on the floor',
      },
      issueText: {
        ar: 'ينفد ورق التذاكر في أيام الذروة، ويقف عشرات المواطنين في صف طويل لا يدرون أي شباك يخدم معاملتهم.',
        fr: 'Le papier des tickets manque les jours de pointe, et des dizaines de citoyens font la queue sans savoir quel guichet traite leur opération.',
        en: 'Ticket paper runs out on peak days while dozens of citizens stand in a long line with no idea which counter handles their transaction.',
      },
      fixTitle: {
        ar: 'تذكرة رقمية فورية موجّهة للشباك المختص',
        fr: 'Un ticket numérique instantané, orienté vers le guichet compétent',
        en: 'An instant digital ticket routed to the right counter',
      },
      fixText: {
        ar: 'يختار المواطن نوع المعاملة من هاتفه أو عبر مسح QR عند المدخل (سحب، إيداع، فتح حساب، صرف) ويحصل على رقمه فوراً.',
        fr: 'Le citoyen choisit le type d’opération depuis son téléphone ou via le QR à l’entrée — retrait, dépôt, ouverture de compte, change — et obtient son numéro aussitôt.',
        en: 'The citizen picks the transaction type from their phone or via the entry QR (withdrawal, deposit, account opening, exchange) and gets their number instantly.',
      },
      issueImage: scenarioImg('banks', 1, 'issue'),
      fixImage: scenarioImg('banks', 1, 'fix'),
    },
    {
      chapter: 2,
      issueTitle: {
        ar: 'قاعة متوترة وضغط عصبي على الأعوان',
        fr: 'Une salle tendue et une pression nerveuse sur les agents',
        en: 'A tense hall and stressed-out staff',
      },
      issueText: {
        ar: 'الوقوف الطويل والضجيج يرفعان توتر المواطنين، فينعكس ذلك عصبية أمام الشباك وإرهاقاً للموظفين.',
        fr: 'L’attente debout et le vacarme montent le stress des citoyens, ce qui se traduit par de l’irritation au guichet et de la fatigue pour les employés.',
        en: 'Long standing and noise raise citizens’ tension — it shows as irritation at the counter and exhaustion for employees.',
      },
      fixTitle: {
        ar: 'وصول هادئ إلى الشباك في اللحظة المناسبة',
        fr: 'Une arrivée sereine au guichet, au bon moment',
        en: 'A calm arrival at the counter, at just the right moment',
      },
      fixText: {
        ar: 'يقضي الزبون مشاويره القريبة ولا يدخل القاعة إلا عند اقتراب رقمه، فيتقدم إلى الشباك (Guichet 02) مرتاحاً ومستعداً بوثائقه.',
        fr: 'Le client boucle ses courses à proximité et n’entre dans la salle qu’à l’approche de son numéro : il se présente au guichet 02 détendu, documents en main.',
        en: 'The client runs nearby errands and only enters the hall as their number nears — they step up to Guichet 02 relaxed, documents in hand.',
      },
      issueImage: scenarioImg('banks', 2, 'issue'),
      fixImage: scenarioImg('banks', 2, 'fix'),
    },
    {
      chapter: 3,
      issueTitle: {
        ar: 'شباك مكتظ وشباك آخر شبه فارغ',
        fr: 'Un guichet bondé, un autre quasi vide',
        en: 'One counter jammed, another half empty',
      },
      issueText: {
        ar: 'توزيع غير متوازن للعملاء بين الشبابيك وغياب مؤشرات دقيقة حول مدة معالجة كل خدمة.',
        fr: 'Répartition déséquilibrée des clients entre les guichets et absence d’indicateurs précis sur la durée de traitement de chaque service.',
        en: 'Unbalanced client distribution across counters, with no precise metrics on how long each service takes.',
      },
      fixTitle: {
        ar: 'توزيع تلقائي ومؤشرات أداء حية',
        fr: 'Répartition automatique et indicateurs de performance en direct',
        en: 'Automatic distribution and live performance metrics',
      },
      fixText: {
        ar: 'يوجّه بلاصتي العميل التالي تلقائياً إلى أول شباك متاح مع لوحة تقارير يومية للإدارة حول كل شباك وفرع.',
        fr: 'BLASTI envoie automatiquement le client suivant vers le premier guichet libre, avec un tableau de rapports quotidien pour la direction sur chaque guichet et chaque agence.',
        en: 'BLASTI auto-sends the next client to the first free counter, with daily report dashboards for management covering every counter and branch.',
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
