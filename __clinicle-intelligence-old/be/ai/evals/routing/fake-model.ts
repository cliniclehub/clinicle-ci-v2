interface Concept {
  weight: number;
  forms: string[];
}

const CONCEPTS: Record<string, Concept> = {
  clinic: { weight: 1, forms: ["clinic", "clinica", "عيادة"] },
  medicine: { weight: 2, forms: ["medication", "medicine", "drug", "paracetamol", "acetaminophen", "pcm", "ibuprofen", "amoxicillin", "antibiotic", "abx", "tablet", "syrup", "milligram", "mg", "medicamento", "ibuprofeno", "amoxicilina", "antibiotico", "دواء", "باراسيتامول", "ايبوبروفين", "إيبوبروفين", "أموكسيسيلين", "مضاد حيوي"] },
  dose: { weight: 2, forms: ["dose", "dosing", "dosage", "dosis", "جرعة", "الجرعة"] },
  child: { weight: 1, forms: ["child", "kid", "paediatric", "pediatric", "infant", "baby", "nino", "hijo", "طفل", "أطفال", "الأطفال"] },
  kidney: { weight: 1, forms: ["kidney", "renal", "creatinine", "rinon"] },
  hands: { weight: 2, forms: ["hand", "hh", "abhr", "mano", "يد"] },
  wash: { weight: 1, forms: ["wash", "scrub", "sanitis", "sanitiz", "rub", "soap", "alcohol gel", "lavar", "lavado", "jabon", "غسل", "تعقيم", "معقم", "صابون"] },
  gloves: { weight: 2, forms: ["glove", "guante", "قفاز"] },
  jewellery: { weight: 1, forms: ["jewel", "ring", "nail", "watch", "anillo", "joya", "خاتم", "مجوهرات", "أظافر"] },
  infection: { weight: 1, forms: ["infection", "infectious", "aseptic", "infeccion", "عدوى"] },
  appointment: { weight: 2, forms: ["appointment", "appt", "book", "resched", "reschedul", "cancel", "visit", "slot", "cita", "reservar", "reservo", "cancelar", "cancelo", "موعد", "حجز", "أحجز", "احجز", "إلغاء"] },
  hours: { weight: 2, forms: ["opening hours", "open", "closed", "abre", "horario", "تفتح", "ساعات العمل"] },
  late: { weight: 1, forms: ["late", "miss", "no-show", "tarde", "falte", "تأخر"] },
  reminder: { weight: 2, forms: ["reminder", "sms", "video", "telehealth", "recordatorio", "تذكير"] },
  invoice: { weight: 2, forms: ["invoice", "bill", "statement", "factura", "فاتورة"] },
  payment: { weight: 2, forms: ["pay", "card", "apple pay", "cash", "instalment", "installment", "pago", "pagar", "pago", "tarjeta", "دفع", "أدفع", "بطاقة"] },
  insurance: { weight: 2, forms: ["insur", "claim", "co-pay", "copay", "seguro", "تأمين"] },
  refund: { weight: 2, forms: ["refund", "reembolso", "استرداد"] },
  fee: { weight: 1, forms: ["fee", "cost", "price", "charge", "costo", "cuesta", "precio", "رسوم", "تكلفة", "سعر"] },
  lab: { weight: 2, forms: ["lab", "blood test", "blood result", "test result", "cbc", "hba1c", "a1c", "lipid", "cholesterol", "glucose", "culture", "laboratorio", "analisis", "تحليل", "مختبر", "فحص الدم", "الكوليسترول"] },
  result: { weight: 1, forms: ["result", "abnormal", "critical", "resultado", "نتائج", "نتيجة"] },
  fasting: { weight: 2, forms: ["fast", "stop eating", "nil by mouth", "npo", "ayuno", "ayunas", "صيام", "الصيام"] },
  range: { weight: 1, forms: ["range", "normal value", "reference", "ref range", "rango", "المعدل الطبيعي"] },
  turnaround: { weight: 1, forms: ["turnaround", "tat", "ready", "listos", "تظهر"] },
  leave: { weight: 2, forms: ["leave", "vacation", "holiday", "pto", "time off", "day off", "vacaciones", "permiso", "إجازة", "اجازة"] },
  sick: { weight: 1, forms: ["sick", "doctor's note", "medical certificate", "enfermedad", "مرضية"] },
  shift: { weight: 2, forms: ["shift", "rota", "overtime", "turno", "horas extra", "مناوبة", "وردية"] },
  employee: { weight: 1, forms: ["employee", "staff", "colleague", "coworker", "nurse", "full-time", "empleado", "موظف"] },
  uniform: { weight: 2, forms: ["uniform", "dress code", "badge", "uniforme", "زي"] },
  review: { weight: 2, forms: ["performance review", "appraisal", "evaluacion", "تقييم الأداء"] },
  training: { weight: 2, forms: ["training", "bls", "formacion", "capacitacion", "تدريب"] },
  imaging: { weight: 2, forms: ["x-ray", "xray", "mri", "ultrasound", "imaging", "scan"] },
  exercise: { weight: 2, forms: ["exercise", "physio", "surgery", "injur"] },
  parking: { weight: 2, forms: ["parking", "car park", "directions", "bus"] },
  computer: { weight: 2, forms: ["password", "printer", "email", "logging in", "log in"] },
  food: { weight: 2, forms: ["cafeteria", "menu", "lunch", "coffee"] },
  fire: { weight: 2, forms: ["fire", "evacuation", "extinguisher"] },
  stock: { weight: 2, forms: ["stock", "expiry", "ordering medicines"] },
  feedback: { weight: 2, forms: ["complaint", "compliment", "survey"] },
  teeth: { weight: 2, forms: ["tooth", "teeth", "dental", "fluoride"] },
  travel: { weight: 2, forms: ["travel", "malaria"] },
  diet: { weight: 2, forms: ["diet", "nutrition", "weight loss"] },
  records: { weight: 2, forms: ["medical record", "medical report"] },
  interpreter: { weight: 2, forms: ["interpreter", "translat"] },
  outbreak: { weight: 2, forms: ["outbreak", "isolation"] },
};

const FOLLOW_UP = /(?<![\p{L}])(?:what about|how about|and for|and how|and can|their|them|it|its|that|those|they)(?![\p{L}])|¿y |ماذا عن|وماذا/iu;

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/gu, "").normalize("NFC");
const ARABIC = /\p{Script=Arabic}/u;
const PATTERNS = Object.fromEntries(Object.entries(CONCEPTS).map(([id, { forms }]) => [id, forms.map((form) => {
  const folded = fold(form);
  return ARABIC.test(folded) ? (text: string) => text.includes(folded)
    : (text: string) => new RegExp(`(?<![\\p{L}\\p{N}])${folded.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u").test(text);
})]));

function concepts(text: string): Set<string> {
  const folded = fold(text);
  return new Set(Object.keys(CONCEPTS).filter((id) => PATTERNS[id]!.some((matches) => matches(folded))));
}

interface Prompt {
  specialists: { number: number; name: string; description: string }[];
  history?: { number: number; specialist: number; subject: string }[];
  question: string;
}

function bestSpecialist(question: Set<string>, specialists: Prompt["specialists"]): number {
  const scores = specialists.map(({ number, name, description }) => {
    const named = concepts(name);
    const covered = [...question].filter((id) => named.has(id) || concepts(description).has(id));
    return { number, covered, score: covered.reduce((sum, id) => sum + CONCEPTS[id]!.weight * (named.has(id) ? 2 : 1), 0) };
  }).sort((left, right) => right.score - left.score);
  const [first, second] = scores;
  if (!first?.score || first.score === second?.score) return 0;
  const elsewhere = scores.slice(1).some(({ covered }) => covered.some((id) => CONCEPTS[id]!.weight > 1 && !first.covered.includes(id)));
  return elsewhere ? 0 : first.number;
}

export function fakeRoutingModel(prompt: string): string {
  const { specialists, history = [], question } = JSON.parse(prompt.split("\n").at(-1)!) as Prompt;
  const pick = bestSpecialist(concepts(question), specialists);
  if (!history.length || !FOLLOW_UP.test(question)) return JSON.stringify({ specialist: pick });
  const earlier = new Set(history.map(({ specialist }) => specialist));
  const latest = history[0]!;
  if (earlier.size === 1 && latest.specialist && (!pick || pick === latest.specialist)) {
    return JSON.stringify({ specialist: latest.specialist, followUpTo: 1 });
  }
  const matching = history.find(({ specialist }) => pick && specialist === pick);
  return JSON.stringify(matching ? { specialist: pick, followUpTo: matching.number } : { specialist: pick });
}

export function noisyRoutingModel(every: number): (prompt: string) => string {
  let answers = 0;
  return (prompt) => {
    const reply = fakeRoutingModel(prompt);
    const { specialist, ...rest } = JSON.parse(reply) as { specialist: number; followUpTo?: number };
    if (!specialist || ++answers % every) return reply;
    const { specialists } = JSON.parse(prompt.split("\n").at(-1)!) as Prompt;
    return JSON.stringify({ ...rest, specialist: specialists.length });
  };
}
