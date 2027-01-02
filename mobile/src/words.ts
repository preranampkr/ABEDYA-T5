// Screen words in English and Malayalam. Only the labels people tap and scan are translated; longer
// explanations stay in English for now. The Malayalam needs checking by a native speaker before a drill.
const ml: Record<string, string> = {
  'Needs': 'ആവശ്യങ്ങൾ',
  'People': 'ആളുകൾ',
  'Boats': 'ബോട്ടുകൾ',
  'Team': 'ടീം',
  'Boats and supplies': 'ബോട്ടുകളും സാധനങ്ങളും',
  'Missing people': 'കാണാതായവർ',
  'Team phones': 'ടീം ഫോണുകൾ',
  'Add need': 'ആവശ്യം ചേർക്കുക',
  'What is needed': 'എന്താണ് വേണ്ടത്',
  'Where': 'എവിടെ',
  'How many people': 'എത്ര പേർ',
  'People on a roof': 'മേൽക്കൂരയിൽ ആളുകൾ',
  'Needs a doctor': 'ഡോക്ടർ വേണം',
  'Food and water': 'ഭക്ഷണവും വെള്ളവും',
  'Elderly or children': 'പ്രായമായവരും കുട്ടികളും',
  'Add my GPS position': 'എന്റെ GPS സ്ഥാനം ചേർക്കുക',
  'Waiting': 'കാത്തിരിക്കുന്നു',
  'Boat on the way': 'ബോട്ട് വരുന്നു',
  'Rescued': 'രക്ഷപ്പെടുത്തി',
  'Closed': 'അടച്ചു',
  'Mark found': 'കണ്ടെത്തി',
  'Mark missing': 'കാണാനില്ല',
  'Found': 'കണ്ടെത്തി',
  'Missing': 'കാണാനില്ല',
  'Big screen': 'വലിയ സ്ക്രീൻ',
  'People rescued': 'രക്ഷപ്പെടുത്തിയവർ',
  'Already safe: close this need': 'സുരക്ഷിതരായി: ഈ ആവശ്യം അടയ്ക്കുക',
  'Add missing person': 'കാണാതായ ആളെ ചേർക്കുക',
  'Missing person’s name': 'കാണാതായ ആളുടെ പേര്',
  'People brought to safety': 'സുരക്ഷിതരാക്കിയവർ',
  'Save': 'സേവ് ചെയ്യുക',
  'Cancel': 'വേണ്ട',
}

let lang: 'en' | 'ml' = (() => { try { return localStorage.getItem('setu-lang') === 'ml' ? 'ml' : 'en' } catch { return 'en' } })()
export const language = () => lang
export function setLanguage(next: 'en' | 'ml') {
  lang = next
  try { localStorage.setItem('setu-lang', next) } catch { /* the choice lasts until the app closes */ }
}
/** "Send Boat 1 to this need", as one phrase, since Malayalam puts the verb last. */
export const sendTo = (tag: string) => (lang === 'ml' ? `${tag} ഈ ആവശ്യത്തിലേക്ക് അയയ്ക്കുക` : `Send ${tag} to this need`)
/** The word in the chosen language; English when there is no translation yet. */
export const t = (en: string) => (lang === 'ml' ? ml[en] ?? en : en)
