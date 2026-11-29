export type Ampel = 'green' | 'yellow' | 'red'
export type FreezerTyp = 'fertig' | 'roh'
export type WochenSlot = 'Mittag' | 'Abend'
export type Chef = string
export type Tab = 'woche' | 'gefriertruhe' | 'einkauf' | 'rezepte' | 'mehr'

export interface FreezerItem {
  id: string
  typ: FreezerTyp
  emoji: string
  name: string
  menge: string
  datum: string
  ampel: Ampel
}

export interface PantryItem {
  id: string
  emoji: string
  name: string
  menge: string
  ampel: Ampel
  baldVerbrauchen?: boolean
  datum?: string
}

export type MittagTyp = 'kein' | 'leicht' | 'normal'
export type AbendTyp  = 'leicht' | 'normal'
export interface TagMahlzeitenKonfig {
  mittag: MittagTyp
  abend:  AbendTyp
}

export interface WeekPlanEntry {
  tag: string
  slot: WochenSlot
  emoji: string
  gericht: string
  minuten: number
  quelle: string
  chef: Chef
  mahlzeitTyp?: 'leicht' | 'normal'
  zutatenschonDa?: boolean
  zutatenSchonGekauft?: string[]
  resteEsser?: { [chefId: string]: string }
  eigenesEssen?: { [chefId: string]: string }
}

export interface ChangeProposal {
  id: string
  type?: 'chef' | 'einkauf' | 'tauschen' | 'nwtauschen' | 'verschieben' | 'entfernen' | 'gericht'  // undefined = 'chef' (Rückwärtskompatibilität)
  tag: string
  slot?: WochenSlot           // chef + tauschen + verschieben + entfernen + gericht proposals
  vonChef: Chef
  fuerChef?: Chef             // chef + tauschen proposals
  newChef?: Chef              // chef proposals
  vorgeschlagene?: Chef       // einkauf proposals
  createdAt: string
  weekStart?: string         // ISO-Montag der betroffenen Woche; undefined = CW (Rückwärtskompatibilität)
  // tauschen proposals:
  nachTag?: string
  nachSlot?: WochenSlot
  // verschieben proposals:
  dstTag?: string
  dstSlot?: WochenSlot
  dstNextWeek?: boolean
  // gericht proposals:
  newGericht?: string
  newEmoji?: string
  ablehnungsGrund?: string
}

export type Wish = {
  id: string
  person: Chef
  tag: string
  slot: WochenSlot
  postConfirm?: boolean
} & (
  | { type: 'alternative'; emoji: string; dishName: string }
  | { type: 'ergaenzung'; text: string }
)

export interface RemyVorschlag {
  emoji: string
  name: string
  info: string
  minuten: number
}

export interface Rezeptzutat {
  menge: string
  name: string
  typ: string
  fuer?: string     // Name der Person, für die diese Zutat allergiegerecht angepasst wurde
  ersetzt?: string  // Name der Original-Zutat, die diese fuer-Zutat ersetzt (Paarungs-Schlüssel)
}

export interface Rezept {
  name: string
  emoji: string
  zutaten: Rezeptzutat[]
  schritte: string[]
  minuten: number
  schwierigkeit: string
  ersetzteZutaten?: string[]
  personenAnzahl?: number
  rezeptVersion?: number
  offeneAllergene?: string[]  // deterministic post-check: unresolved issues after Rémy retry
  arbeitszeitMinuten?: number
  zeitGeschaetzt?: boolean
  quelle?: string
  quelleUrl?: string
  notizen?: string
  fuerGericht?: string  // slot-key entries: planned dish name this recipe was generated for
}

export interface RezeptbewertungEintrag {
  memberId: Chef
  sterne: number
  datum: string
}

export interface RezeptbuchEntry {
  id: string
  rezept: Rezept
  kategorie: string | null
  isFavorit: boolean
  sterneSumme: number
  anzahlStimmen: number
  bewertungen: RezeptbewertungEintrag[]
  zuletztGekocht: string | null
  malGekocht: number
  vermeiden: boolean
  erstelltVon: Chef
  erstelltAm: string
  manuellGespeichert: boolean
}

export interface ShoppingItem {
  id: string
  name: string
  menge: string
  kategorie: string
  erledigt: boolean
  tag?: string
  slot?: WochenSlot
  gericht?: string
  nextWeek?: boolean
  fromLastWeek?: boolean
  fuer?: string
  eigenesEssen?: boolean
  eigenesEssenBase?: string
  updatedAt?: string
}

export interface DayAttendance {
  tag: string
  mittagAnwesend: Chef[]
  abendAnwesend: Chef[]
  gaeste: number
}

export interface NextWeekWish {
  id: string
  person: Chef
  text: string
}

export interface PlanSettings {
  planWE: boolean | null
  mittagsloseTage: string[] | null
  mahlzeitenKonfig?: Record<string, TagMahlzeitenKonfig>
  mahlzeitenBestaetigt?: boolean
}

export interface NextWeekData {
  wochenchef: Chef
  wishes: NextWeekWish[]
  plan?: WeekPlanEntry[]
  mealsData?: Record<string, Rezept>
  planConfirmed?: boolean
  attendance?: DayAttendance[]
  attendanceConfirmed?: Chef[]
  planSettings?: PlanSettings
  wochenchefAutoAssigned?: boolean
  shoppingList?: ShoppingItem[]
  isDraft?: boolean
}

export interface ChefStat {
  count: number
  lastCook: string | null
}

export interface WochenchefStat {
  count: number
  lastWeek: string | null
}

export type MemberRole = 'owner' | 'member' | 'parent' | 'admin'

export interface FamilyMember {
  id: Chef
  name: string
  allergien: string[]
  vorlieben: string[]
  abneigungen?: string[]
  chefStat?: ChefStat
  wochenchefStat?: WochenchefStat
  istKind?: boolean
}

export interface Invitation {
  id: string
  targetKuerzel: string
  email: string
  invitedRole: MemberRole
  status: 'pending' | 'accepted' | 'expired' | 'revoked'
  expiresAt: string
  createdAt: string
}

export const DEFAULT_LAEDEN = ['Aldi', 'Edeka', 'Kaufland', 'Netto', 'Sonstiges']

export interface ErnährungsVorgabe {
  grundhaltung?: 'alles' | 'vegetarisch' | 'vegan'
  vegetarischeTage?: string[]
  fleischMaxProWoche?: number
  fischMinProWoche?: number
  fischModus?: 'mindestens' | 'etwa'
  saisonalBevorzugen?: boolean
}

export interface FamilyProfile {
  members: FamilyMember[]
  laeden: string[]
  zutatenLaden: Record<string, string>
  defaultMealConfig?: Record<string, TagMahlzeitenKonfig>
  defaultPlanWE?: boolean
  zutatenWarengruppe?: Record<string, string>
  zutatenAliase?: Record<string, string>
  ernährungsVorgabe?: ErnährungsVorgabe
}

export type GangTyp = 'fruehstueck' | 'vorspeise' | 'hauptgericht' | 'dessert'

export interface BesondererGast {
  id: string
  name?: string
  allergien: string[]
}

export interface BesondererGang {
  id: string
  typ: GangTyp
  aktiv: boolean
  allergenHinweis?: string[]  // Personennamen, die ohne KI nicht angepasst werden konnten
  gericht?: string
  emoji?: string
  chef?: Chef
  rezept?: Rezept
}

export interface BesondererTagMahlzeit {
  typ: 'Frühstück' | 'Mittag' | 'Abend'
  aktiv: boolean
  anwesend: Chef[]
  gaeste: BesondererGast[]
  gaenge: BesondererGang[]
}

export interface BesondererTag {
  id: string
  datum: string       // YYYY-MM-DD
  name: string
  emoji: string
  mahlzeiten: BesondererTagMahlzeit[]
  festgemacht: boolean
  createdBy: Chef
  createdAt: string
}

export interface AppState {
  weekPlan: WeekPlanEntry[]
  mealsData: Record<string, Rezept>
  mittagsloseTage: string[]
  planWE: boolean
  freezerItems: FreezerItem[]
  pantryItems: PantryItem[]
  wishes: Wish[]
  zustimmungen: string[]
  vorschlaege: RemyVorschlag[]
  choDay: string
  choSlot: WochenSlot | ''
  shoppingList: ShoppingItem[]
  activeTab: Tab
  loading: boolean
  remyLoading: boolean
}

export const INITIAL_STATE: AppState = {
  weekPlan: [],
  mealsData: {},
  mittagsloseTage: [],
  planWE: false,
  freezerItems: [],
  pantryItems: [],
  wishes: [],
  zustimmungen: [],
  vorschlaege: [],
  choDay: '',
  choSlot: '',
  shoppingList: [],
  activeTab: 'woche',
  loading: false,
  remyLoading: false,
}
