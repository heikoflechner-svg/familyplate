import { supabase, getFamilyId } from './supabase'
import type { WeekPlanEntry, Rezept, Wish, RemyVorschlag, WochenSlot, DayAttendance, Chef, ShoppingItem, ChangeProposal, NextWeekData, NextWeekWish, PlanSettings, FamilyMember, TagMahlzeitenKonfig, RezeptbuchEntry, GangTyp } from './state'
import { checkAllergens } from './allergenCheck'
import { migrateMealsDataAddSlotKeys, isFullRecipe } from './mealsDataUtils'
// Re-export: alle bisherigen Importpfade funktionieren weiterhin
export { isFullRecipe } from './mealsDataUtils'
import { rewriteShoppingItemsForDish } from './shoppingLogic'

function toLocalDateIso(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function getMondayIso(d: Date = new Date()): string {
  const date = new Date(d)
  const dow = date.getDay()
  date.setDate(date.getDate() + (dow === 0 ? -6 : 1 - dow))
  return toLocalDateIso(date)
}

export function getNextMondayIso(d: Date = new Date()): string {
  const date = new Date(d)
  const dow = date.getDay()
  date.setDate(date.getDate() + (dow === 0 ? 1 : 8 - dow))
  return toLocalDateIso(date)
}

export async function loadWeekPlan(): Promise<{ plan: WeekPlanEntry[]; mealsData: Record<string, Rezept>; wishes: Wish[]; attendance: DayAttendance[]; attendanceConfirmed: Chef[]; shoppingList: ShoppingItem[]; proposals: ChangeProposal[]; wochenchef: Chef; planConfirmed: boolean; shopDone: boolean; shoppingDays: string[]; shoppingPersons: Record<string, Chef>; weekStart: string | null; planSettings: PlanSettings | null }> {
  const { data, error } = await supabase
    .from('week_plans')
    .select('plan_data, meals_data, wishes, attendance, shopping_list, proposals, wochenchef, plan_confirmed, shopping_done, shopping_day, shopping_persons, week_start, plan_settings')
    .eq('family_id', getFamilyId())
    .order('updated_at', { ascending: false })
    .limit(1)
    .single()

  if (error || !data) return { plan: [], mealsData: {}, wishes: [], attendance: [], attendanceConfirmed: [], shoppingList: [], proposals: [], wochenchef: '', planConfirmed: false, shopDone: false, shoppingDays: [], shoppingPersons: {}, weekStart: null, planSettings: null }

  const rawAttendance = data.attendance
  let attendance: DayAttendance[] = []
  let attendanceConfirmed: Chef[] = []
  if (Array.isArray(rawAttendance)) {
    attendance = rawAttendance as DayAttendance[]
  } else if (rawAttendance && typeof rawAttendance === 'object') {
    const raw = rawAttendance as Record<string, unknown>
    attendance = (raw.days as DayAttendance[]) ?? []
    attendanceConfirmed = (raw.confirmed as Chef[]) ?? []
  }

  return {
    plan: Array.isArray(data.plan_data) ? (data.plan_data as WeekPlanEntry[]) : [],
    mealsData: filterLockKeys((data.meals_data as Record<string, Rezept>) ?? {}),
    wishes: Array.isArray(data.wishes) ? (data.wishes as Wish[]) : [],
    attendance,
    attendanceConfirmed,
    shoppingList: Array.isArray(data.shopping_list) ? (data.shopping_list as ShoppingItem[]) : [],
    proposals: Array.isArray(data.proposals) ? (data.proposals as ChangeProposal[]) : [],
    wochenchef: ((data.wochenchef as Chef | null) ?? ''),
    planConfirmed: (data.plan_confirmed as boolean | null) ?? false,
    shopDone: (data.shopping_done as boolean | null) ?? false,
    shoppingDays: ((data.shopping_day as string | null) ?? '').split(',').filter(Boolean),
    shoppingPersons: (data.shopping_persons as Record<string, Chef> | null) ?? {},
    weekStart: (data.week_start as string | null) ?? null,
    planSettings: (data.plan_settings as PlanSettings | null) ?? null,
  }
}

export async function saveShoppingPersons(persons: Record<string, Chef>): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  const value = Object.keys(persons).length > 0 ? persons : null
  if (existing?.id) {
    await supabase.from('week_plans').update({ shopping_persons: value }).eq('id', existing.id)
  }
}

export async function saveWeekStart(weekStart: string): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()
  if (existing?.id) {
    await supabase.from('week_plans').update({ week_start: weekStart }).eq('id', existing.id)
  }
}

export async function loadNextWeekData(): Promise<{ nextWeekStart: string | null; nextWeekData: NextWeekData | null }> {
  const { data, error } = await supabase
    .from('week_plans')
    .select('next_week_start, next_week_data')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()
  if (error || !data) return { nextWeekStart: null, nextWeekData: null }
  return {
    nextWeekStart: (data.next_week_start as string | null) ?? null,
    nextWeekData: (data.next_week_data as NextWeekData | null) ?? null,
  }
}

export async function saveNextWeekData(weekStart: string, data: NextWeekData): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()
  if (existing?.id) {
    await supabase.from('week_plans')
      .update({ next_week_start: weekStart, next_week_data: data })
      .eq('id', existing.id)
  }
}

// Ergebnis-Typ für den schreibfreien Probelauf
export type WochenwechselProbeErgebnis = {
  status: 'würde-wechseln' | 'nw-nicht-geplant' | 'abbruch-daten-fehlen' | 'abbruch-plan-leer' | 'fehler'
  von?: string
  nach?: string
  nextMondayFormatted?: string  // z.B. "Mo 07.12."
  gerichte: number
  rezepte: number
  artikel: number
  carryOver: number  // offene manuelle Artikel der laufenden Woche
  grund?: string
}

// Simuliert IMMER den nächsten Wochenwechsel (unabhängig vom aktuellen Datum).
// Schreibt nichts in die DB.
export async function dryRunActivateNextWeek(): Promise<WochenwechselProbeErgebnis> {
  try {
    const { data: existing } = await supabase
      .from('week_plans')
      .select('id, next_week_start, next_week_data, week_start, shopping_list')
      .eq('family_id', getFamilyId())
      .limit(1)
      .single()
    if (!existing?.id) return { status: 'fehler', grund: 'Kein Wochenplan in DB', gerichte: 0, rezepte: 0, artikel: 0, carryOver: 0 }

    const weekStart = existing.week_start as string | null
    const nextStart = existing.next_week_start as string | null
    const nextData = existing.next_week_data as NextWeekData | null
    const shoppingList = Array.isArray(existing.shopping_list) ? (existing.shopping_list as ShoppingItem[]) : []

    // Ziel: immer der nächste Montag simulieren
    const targetMonday = nextStart ?? getNextMondayIso()
    const d = new Date(targetMonday + 'T00:00:00')
    const nextMondayFormatted = `Mo ${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.`

    // Carry-over: undone manual items without gericht
    const carryOver = shoppingList.filter(i => !i.erledigt && !i.gericht).length

    // Guard B: dieselben Prüfungen wie activateNextWeek
    if (nextStart && !nextData) {
      return { status: 'abbruch-daten-fehlen', von: weekStart ?? undefined, nach: targetMonday, nextMondayFormatted, grund: 'next_week_start gesetzt, aber next_week_data null', gerichte: 0, rezepte: 0, artikel: 0, carryOver }
    }
    if (nextData?.planConfirmed && (!nextData.plan || nextData.plan.length === 0)) {
      return { status: 'abbruch-plan-leer', von: weekStart ?? undefined, nach: targetMonday, nextMondayFormatted, grund: 'planConfirmed true aber plan leer', gerichte: 0, rezepte: 0, artikel: 0, carryOver }
    }

    if (!nextData) {
      return { status: 'nw-nicht-geplant', von: weekStart ?? undefined, nach: targetMonday, nextMondayFormatted, gerichte: 0, rezepte: 0, artikel: 0, carryOver }
    }

    console.info('[activateNextWeek-probe]',
      'von', weekStart, '→', targetMonday,
      `Gerichte: ${nextData.plan?.length ?? 0}`,
      `Rezepte: ${Object.keys(nextData.mealsData ?? {}).length}`,
      `Artikel: ${nextData.shoppingList?.length ?? 0}`,
      `carryOver: ${carryOver}`
    )

    return {
      status: 'würde-wechseln',
      von: weekStart ?? undefined,
      nach: targetMonday,
      nextMondayFormatted,
      gerichte: nextData.plan?.length ?? 0,
      rezepte: Object.keys(nextData.mealsData ?? {}).length,
      artikel: nextData.shoppingList?.length ?? 0,
      carryOver,
    }
  } catch (err) {
    return { status: 'fehler', grund: String(err), gerichte: 0, rezepte: 0, artikel: 0, carryOver: 0 }
  }
}

export async function activateNextWeek(): Promise<{ weekStart: string | null; nextWeekData: NextWeekData | null; aborted?: string }> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id, next_week_start, next_week_data, shopping_list, plan_data, meals_data, attendance, week_start, wochenchef, proposals')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (!existing?.id) return { weekStart: null, nextWeekData: null }

  const nextStart = existing.next_week_start as string | null
  const nextData = existing.next_week_data as NextWeekData | null
  const oldWeekStart = existing.week_start as string | null
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 80) : 'server'

  // ── Guard B: Festgemachten NW-Plan nie stillschweigend verwerfen ─────────
  if (nextStart && !nextData) {
    console.error('[activateNextWeek] ABBRUCH: next_week_start gesetzt aber next_week_data null',
      { nextStart, oldWeekStart, ua, ts: new Date().toISOString() })
    return { weekStart: null, nextWeekData: null, aborted: 'Wochenwechsel abgebrochen – bitte Heiko melden (next_week_data fehlt)' }
  }
  if (nextData?.planConfirmed && (!nextData.plan || nextData.plan.length === 0)) {
    console.error('[activateNextWeek] ABBRUCH: planConfirmed true aber plan leer',
      { nextStart, oldWeekStart, ua, ts: new Date().toISOString() })
    return { weekStart: null, nextWeekData: null, aborted: 'Wochenwechsel abgebrochen – bitte Heiko melden (Plan bestätigt aber leer)' }
  }

  // ── Logging D (vorher) ───────────────────────────────────────────────────
  console.info('[activateNextWeek] start',
    'von', oldWeekStart, '→', nextStart ?? getMondayIso(),
    `Gerichte: ${nextData?.plan?.length ?? 0}`,
    `Rezepte: ${Object.keys(nextData?.mealsData ?? {}).length}`,
    `Artikel: ${nextData?.shoppingList?.length ?? 0}`,
    ua, new Date().toISOString()
  )

  // ── Laufende Woche archivieren (vor dem Überschreiben) ───────────────────
  const currentPlanData = Array.isArray(existing.plan_data) ? existing.plan_data : []
  if (currentPlanData.length > 0) {
    const archiveWeekStart = oldWeekStart ?? getMondayIso()
    try {
      await supabase.from('week_history').upsert({
        family_id: getFamilyId(),
        week_start: archiveWeekStart,
        wochenchef: (existing.wochenchef as string | null) ?? '',
        plan: currentPlanData,
        meals_data: (existing.meals_data as object | null) ?? {},
        attendance: existing.attendance ?? null,
      }, { onConflict: 'family_id,week_start' })
    } catch (archiveErr) {
      console.error('[activateNextWeek] week_history Archivierung fehlgeschlagen (nicht kritisch):', archiveErr)
    }
  }

  // ── Sicherheitsnetz C: NW-Plan vor dem Löschen in week_history sichern ───
  // Voraussetzung: UNIQUE(family_id, week_start) auf week_history muss existieren.
  // SQL falls nicht vorhanden: ALTER TABLE week_history ADD CONSTRAINT uq_week_history_family_week UNIQUE (family_id, week_start);
  if (nextStart && nextData?.plan?.length) {
    try {
      await supabase.from('week_history').upsert({
        family_id: getFamilyId(),
        week_start: nextStart,
        wochenchef: nextData.wochenchef ?? '',
        plan: nextData.plan,
        meals_data: nextData.mealsData ?? {},
        attendance: nextData.attendance ?? null,
      }, { onConflict: 'family_id,week_start' })
    } catch (backupErr) {
      console.error('[activateNextWeek] NW-Sicherung fehlgeschlagen (nicht kritisch):', backupErr)
    }
  }

  // Carry over manual undone items from old list into new week
  const oldList = Array.isArray(existing.shopping_list) ? (existing.shopping_list as ShoppingItem[]) : []
  const carryOver: ShoppingItem[] = oldList
    .filter(i => !i.erledigt && !i.gericht)
    .map(i => ({ ...i, fromLastWeek: true }))
  const nwList = nextData?.shoppingList ?? []
  const newShoppingList: ShoppingItem[] = [...carryOver, ...nwList]

  // isDraft: Entwurf nicht als bestätigten Plan übernehmen – nur Wochenbeginn und Basisdaten setzen
  const promotePlan = !nextData?.isDraft

  // ── Guard A: Bedingtes UPDATE – nur wenn week_start noch der alte Wert ist ─
  // Verhindert Lost-Write wenn zwei Tabs/Geräte activateNextWeek() parallel aufrufen.
  // .select('id') liefert die aktualisierten Zeilen zurück; leeres Array = anderer Tab war schneller.
  const updatePayload = {
    week_start: nextStart ?? getMondayIso(),
    wochenchef: nextData?.wochenchef ?? '',
    plan_data: promotePlan ? (nextData?.plan ?? []) : [],
    meals_data: promotePlan ? (nextData?.mealsData ?? {}) : {},
    wishes: (nextData?.wishes ?? []) as unknown as NextWeekWish[],
    proposals: (Array.isArray(existing.proposals) ? (existing.proposals as ChangeProposal[]) : []).filter((p: ChangeProposal) => p.weekStart === nextStart),
    attendance: nextData?.attendance
      ? { v: 2, days: nextData.attendance, confirmed: nextData.attendanceConfirmed ?? [] }
      : [],
    plan_confirmed: promotePlan ? (nextData?.planConfirmed ?? false) : false,
    shopping_list: newShoppingList,
    shopping_done: false,
    shopping_day: null,
    shopping_persons: null,
    plan_settings: nextData?.planSettings ?? null,
    next_week_start: null,
    next_week_data: null,
    updated_at: new Date().toISOString(),
  }
  const baseQuery = supabase.from('week_plans').update(updatePayload).eq('id', existing.id)
  const guardedQuery = oldWeekStart ? baseQuery.eq('week_start', oldWeekStart) : baseQuery
  const { data: updatedRows, error: updateError } = await guardedQuery.select('id')

  if (updateError) throw new Error(`activateNextWeek fehlgeschlagen: ${updateError.message}`)

  if (!updatedRows?.length) {
    console.info('[activateNextWeek] anderer Tab war schneller – kein Schreiben', ua, new Date().toISOString())
    return { weekStart: null, nextWeekData: null }
  }

  console.info('[activateNextWeek] gewechselt',
    'von', oldWeekStart, '→', nextStart ?? getMondayIso(),
    `Gerichte: ${nextData?.plan?.length ?? 0}`,
    `Rezepte: ${Object.keys(nextData?.mealsData ?? {}).length}`,
    `Artikel: ${nextData?.shoppingList?.length ?? 0}`,
    ua, new Date().toISOString()
  )

  return { weekStart: nextStart, nextWeekData: nextData }
}

export async function loadWeekHistory(n = 8): Promise<Array<{
  weekStart: string
  wochenchef: string
  plan: WeekPlanEntry[]
  mealsData: Record<string, Rezept>
  attendance: unknown
}> | null> {
  try {
    const { data, error } = await supabase
      .from('week_history')
      .select('week_start, wochenchef, plan, meals_data, attendance')
      .eq('family_id', getFamilyId())
      .order('week_start', { ascending: false })
      .limit(n)
    if (error) {
      console.error('loadWeekHistory Supabase-Fehler:', error)
      return null
    }
    if (!data) return []
    return data.map(row => ({
      weekStart: row.week_start as string,
      wochenchef: (row.wochenchef as string) ?? '',
      plan: (row.plan as WeekPlanEntry[]) ?? [],
      mealsData: (row.meals_data as Record<string, Rezept>) ?? {},
      attendance: row.attendance,
    }))
  } catch (err) {
    console.error('loadWeekHistory Ausnahme:', err)
    return null
  }
}

export async function loadHistoryDishes(n = 4): Promise<string[]> {
  const history = await loadWeekHistory(n)
  const dishes = new Set<string>()
  for (const week of (history ?? [])) {
    for (const entry of week.plan) {
      if (entry.gericht && !entry.gericht.startsWith('Reste:')) {
        dishes.add(entry.gericht)
      }
    }
  }
  return [...dishes]
}

export async function saveShopDone(done: boolean): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase.from('week_plans').update({ shopping_done: done }).eq('id', existing.id)
  }
}

export async function saveShoppingDays(days: string[]): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  const value = days.length > 0 ? days.join(',') : null
  if (existing?.id) {
    await supabase.from('week_plans').update({ shopping_day: value }).eq('id', existing.id)
  } else {
    await supabase.from('week_plans').insert({ family_id: getFamilyId(), plan_data: [], meals_data: {}, wishes: [], shopping_day: value })
  }
}

export async function saveProposals(proposals: ChangeProposal[]): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase.from('week_plans').update({ proposals }).eq('id', existing.id)
  } else {
    await supabase.from('week_plans').insert({ family_id: getFamilyId(), plan_data: [], meals_data: {}, wishes: [], proposals })
  }
}

export async function saveWochenchef(chef: Chef): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase.from('week_plans').update({ wochenchef: chef }).eq('id', existing.id)
  } else {
    await supabase.from('week_plans').insert({ family_id: getFamilyId(), plan_data: [], meals_data: {}, wishes: [], wochenchef: chef })
  }
}

export async function savePlanConfirmed(confirmed: boolean): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase.from('week_plans').update({ plan_confirmed: confirmed }).eq('id', existing.id)
  }
}

export async function saveShoppingList(shoppingList: ShoppingItem[]): Promise<void> {
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase.from('week_plans').update({ shopping_list: shoppingList }).eq('id', existing.id)
  } else {
    await supabase.from('week_plans').insert({ family_id: getFamilyId(), plan_data: [], meals_data: {}, wishes: [], attendance: [], shopping_list: shoppingList })
  }
}

export function getAttendanceForDay(attendance: DayAttendance[], tag: string, chefs: Chef[]): DayAttendance {
  const found = attendance.find(a => a.tag === tag)
  if (!found) return { tag, mittagAnwesend: chefs, abendAnwesend: chefs, gaeste: 0 }
  if (!found.mittagAnwesend) {
    const legacy = (found as unknown as { anwesend?: Chef[] }).anwesend ?? chefs
    return { tag, mittagAnwesend: legacy, abendAnwesend: legacy, gaeste: found.gaeste ?? 0 }
  }
  return found
}

export function getPersonCountForSlot(
  tag: string,
  slot: WochenSlot,
  attendance: DayAttendance[],
  members: FamilyMember[],
): number {
  const allChefs = members.map(m => m.id as Chef)
  const day = getAttendanceForDay(attendance, tag, allChefs)
  const anwesend = slot === 'Mittag' ? day.mittagAnwesend : day.abendAnwesend
  return anwesend.length + (day.gaeste ?? 0)
}

const WOCHENTAGE_ALL = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag']

export function buildDefaultAttendance(
  members: FamilyMember[],
  defaultMealConfig?: Record<string, TagMahlzeitenKonfig>,
  defaultPlanWE?: boolean,
): DayAttendance[] {
  const allChefs = members.map(m => m.id as Chef)
  return WOCHENTAGE_ALL.map(tag => {
    const isWeekend = tag === 'Samstag' || tag === 'Sonntag'
    if (isWeekend && !defaultPlanWE) {
      return { tag, mittagAnwesend: [], abendAnwesend: [], gaeste: 0 }
    }
    const konfig = defaultMealConfig?.[tag]
    const mittagAnwesend = konfig?.mittag === 'kein' ? [] : [...allChefs]
    return { tag, mittagAnwesend, abendAnwesend: [...allChefs], gaeste: 0 }
  })
}

export async function saveAttendance(days: DayAttendance[], confirmed: Chef[]): Promise<void> {
  const payload = { v: 2, days, confirmed }
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase.from('week_plans').update({ attendance: payload }).eq('id', existing.id)
  } else {
    await supabase.from('week_plans').insert({ family_id: getFamilyId(), plan_data: [], meals_data: {}, wishes: [], attendance: payload })
  }
}

export async function saveWeekPlan(
  plan: WeekPlanEntry[],
  mealsData: Record<string, Rezept>,
  wishes: Wish[],
  caller = '',
): Promise<void> {
  console.info('[saveMeals]', caller || 'saveWeekPlan', countFullSlots(mealsData), new Date().toISOString())
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()

  if (existing?.id) {
    await supabase
      .from('week_plans')
      .update({ plan_data: plan, meals_data: mealsData, wishes, updated_at: new Date().toISOString() })
      .eq('id', existing.id)
  } else {
    await supabase
      .from('week_plans')
      .insert({ family_id: getFamilyId(), plan_data: plan, meals_data: mealsData, wishes })
  }
}

export async function loadLastDishes(): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from('week_plans')
      .select('last_dishes')
      .eq('family_id', getFamilyId())
      .limit(1)
      .single()
    if (error || !data) return []
    return (data.last_dishes as string[] | null) ?? []
  } catch {
    return []
  }
}

export async function saveLastDishes(dishes: string[]): Promise<void> {
  try {
    const { data: existing } = await supabase
      .from('week_plans')
      .select('id')
      .eq('family_id', getFamilyId())
      .limit(1)
      .single()
    if (existing?.id) {
      await supabase.from('week_plans').update({ last_dishes: dishes }).eq('id', existing.id)
    }
  } catch {
    // History ist nice-to-have – Fehler still ignorieren
  }
}

export async function generateWeekPlan(params: {
  mittagsloseTage: string[]
  planWE: boolean
  freezerList: string
  pantryList: string
  behaltene?: WeekPlanEntry[]
  neuTage?: string[]
  wishes?: Wish[]
  familyPrompt?: string
  lastDishes?: string[]
  gaesteProTag?: { tag: string; gaeste: number }[]
  memberIds?: string[]
  mahlzeitenKonfig?: Record<string, { mittag: string; abend: string }>
  vermeidenList?: string[]
  empfehlenList?: string[]
  ernährungsHinweis?: string
  rezeptbuchNamen?: string[]
}): Promise<{ plan: WeekPlanEntry[]; mealsData: Record<string, Rezept> }> {
  const resp = await fetch('/api/week-plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({})) as { error?: string; message?: string }
    const msg = errData?.message ?? `HTTP ${resp.status}`
    throw new Error(msg)
  }
  const data = await resp.json()
  const plan = (data.woche as WeekPlanEntry[]) ?? []
  const allergie = (data.allergie as Record<string, string[]>) ?? {}
  // Die Wochenplanung liefert nur noch Gerichtnamen + Allergie-Ersatz (schnell, Sonnet).
  // Daraus bauen wir Rezept-Stubs; volle Zutaten/Schritte werden lazy nachgeladen
  // (beim Antippen eines Gerichts oder beim Erstellen der Einkaufsliste).
  //
  // WICHTIG: Bei Einzel-/Tages-Rerolls enthält `plan` auch die unveränderten
  // `behaltene`-Gerichte, aber `allergie` deckt nur die NEU geplanten Slots ab.
  // Wir dürfen daher nur Stubs für die neu geplanten Slots erzeugen – sonst würden
  // die Stubs beim Merge in den Aufrufern die bestehenden Rezepte + Allergie-Infos
  // aller behaltenen Gerichte überschreiben (Allergie-Warnungen gingen verloren).
  const behalteneKeys = new Set((params.behaltene ?? []).map(e => `${e.tag}-${e.slot}`))
  const mealsData: Record<string, Rezept> = {}
  for (const e of plan) {
    if (behalteneKeys.has(`${e.tag}-${e.slot}`)) continue
    if (mealsData[e.gericht]) continue
    mealsData[e.gericht] = {
      name: e.gericht,
      emoji: e.emoji,
      zutaten: [],
      schritte: [],
      minuten: e.minuten ?? 0,
      schwierigkeit: '',
      ersetzteZutaten: allergie[e.gericht] ?? [],
    }
  }
  return { plan, mealsData }
}

// isFullRecipe ist jetzt in mealsDataUtils definiert (kein Zirkularimport) und wird oben re-exportiert.

function filterLockKeys(meals: Record<string, Rezept>): Record<string, Rezept> {
  return Object.fromEntries(Object.entries(meals).filter(([k]) => !k.startsWith('__gen:')))
}

function countFullSlots(mealsData: Record<string, Rezept>): number {
  return Object.keys(mealsData).filter(k =>
    /^(Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)-/.test(k) && isFullRecipe(mealsData[k])
  ).length
}

export async function fetchFreshMealsData(): Promise<Record<string, Rezept>> {
  const { data } = await supabase
    .from('week_plans')
    .select('meals_data')
    .eq('family_id', getFamilyId())
    .order('updated_at', { ascending: false })
    .limit(1)
    .single()
  return (data?.meals_data as Record<string, Rezept>) ?? {}
}

export async function saveMealsDataOnly(mealsData: Record<string, Rezept>, caller = ''): Promise<void> {
  console.info('[saveMeals]', caller || 'saveMealsDataOnly', countFullSlots(mealsData), new Date().toISOString())
  const { data: existing } = await supabase
    .from('week_plans')
    .select('id')
    .eq('family_id', getFamilyId())
    .limit(1)
    .single()
  if (existing?.id) {
    await supabase
      .from('week_plans')
      .update({ meals_data: mealsData, updated_at: new Date().toISOString() })
      .eq('id', existing.id)
  }
}

// Reads fresh DB state, writes recipe only if not already present, clears lock, returns cleaned mealsData.
// force=true: always write (used for book recipes intentionally chosen by user).
export async function mergeRecipeToDb(
  gericht: string,
  slotKey: string,
  rezept: Rezept,
  force = false,
  caller = '',
): Promise<Record<string, Rezept>> {
  // Leeres Rezept nie speichern (Punkt e)
  if (rezept.zutaten.length === 0 && rezept.schritte.length === 0) {
    const fresh = await fetchFreshMealsData()
    return filterLockKeys(fresh)
  }
  const fresh = await fetchFreshMealsData()
  const lockKey = `__gen:${gericht}`
  const freshClean = filterLockKeys(fresh)
  // Nur Slot-Key prüfen; Name-Key kann ein Rezept eines früheren/anderen Eintrags enthalten
  const existingSlot = freshClean[slotKey] as Rezept | undefined
  const slotMatchesGericht = !existingSlot?.fuerGericht || existingSlot.fuerGericht === gericht
  const existingInDb = slotMatchesGericht ? existingSlot : undefined
  const merged = (!force && isFullRecipe(existingInDb as Rezept | undefined))
    ? freshClean  // DB already has a recipe for this slot — use theirs
    : { ...freshClean, [gericht]: rezept, [slotKey]: { ...rezept, fuerGericht: gericht } }
  const toSave = { ...fresh, ...merged }
  delete toSave[lockKey]
  await saveMealsDataOnly(toSave, caller)
  return merged
}

export async function getRemySuggestions(params: {
  wishes: Wish[]
  zustimmungen: string[]
  choDay: string
  choSlot: WochenSlot | ''
  freezerList: string
  pantryList: string
  familyPrompt?: string
}): Promise<RemyVorschlag[]> {
  const resp = await fetch('/api/remy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...params,
      wishes: params.wishes.map(w =>
        w.type === 'ergaenzung'
          ? { person: w.person, tag: w.tag, slot: w.slot, type: 'ergaenzung', text: w.text }
          : { person: w.person, tag: w.tag, slot: w.slot, type: 'alternative', dishName: w.dishName, emoji: w.emoji }
      ),
    }),
  })
  const data = await resp.json()
  return (data.vorschlaege as RemyVorschlag[]) ?? []
}

let _lastRecipeErrorCode: string | null = null
export function getLastRecipeErrorCode(): string | null { return _lastRecipeErrorCode }

export async function generateRecipe(
  gericht: string,
  emoji: string,
  freezerList: string,
  pantryList: string,
  familyPrompt?: string,
  personCount?: number,
  familyMembersForCheck?: { name: string; allergien: string[] }[],
  mahlzeitTyp?: 'leicht' | 'normal',
  gangTyp?: GangTyp,
): Promise<Rezept | null> {
  _lastRecipeErrorCode = null
  try {
    const resp = await fetch('/api/recipe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gericht, emoji, freezerList, pantryList, familyPrompt, personCount, familyMembersForCheck, mahlzeitTyp, gangTyp }),
    })
    if (!resp.ok) {
      try {
        const errData = await resp.json() as { code?: string }
        _lastRecipeErrorCode = String(errData.code ?? resp.status)
      } catch { _lastRecipeErrorCode = String(resp.status) }
      return null
    }
    const data = await resp.json()
    const r = (data.rezept as Rezept) ?? null
    // Leeres Rezept (0 Zutaten UND 0 Schritte) nie als fertig akzeptieren (Punkt e)
    if (r && r.zutaten.length === 0 && r.schritte.length === 0) {
      _lastRecipeErrorCode = 'empty'
      return null
    }
    return r
  } catch {
    _lastRecipeErrorCode = 'network'
    return null
  }
}

// Returns null on failure so callers skip saving — old personenAnzahl is preserved → retry on next open.
export async function rescaleRecipe(existing: Rezept, newPersonCount: number): Promise<Rezept | null> {
  const oldPersonCount = existing.personenAnzahl ?? 4
  if (oldPersonCount === newPersonCount) return { ...existing, personenAnzahl: newPersonCount }
  try {
    const resp = await fetch('/api/recipe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'rescale',
        existingZutaten: existing.zutaten.map(z => ({ menge: z.menge, name: z.name, typ: z.typ })),
        oldPersonCount,
        newPersonCount,
      }),
    })
    if (!resp.ok) throw new Error('HTTP error')
    const data = await resp.json()
    const zutaten = data.zutaten as Rezept['zutaten']
    if (!Array.isArray(zutaten) || zutaten.length === 0) throw new Error('No zutaten')
    // API returns only {menge,name,typ} — re-apply fuer from existing by name match
    const zutatenMitFuer = zutaten.map(z => {
      const orig = existing.zutaten.find(e => e.name.toLowerCase() === z.name.toLowerCase())
      return orig?.fuer ? { ...z, fuer: orig.fuer } : z
    })
    return { ...existing, zutaten: zutatenMitFuer, personenAnzahl: newPersonCount }
  } catch {
    return null
  }
}

export function rescaleRecipeLocally(recipe: Rezept, newPersonCount: number): Rezept {
  const oldPersonCount = recipe.personenAnzahl ?? 4
  if (oldPersonCount === newPersonCount) return { ...recipe, personenAnzahl: newPersonCount }
  const factor = newPersonCount / oldPersonCount
  const scaleAmount = (menge: string): string => {
    const match = menge.match(/^(\d+([.,]\d+)?)/)
    if (!match) return menge
    const original = parseFloat(match[1].replace(',', '.'))
    if (isNaN(original) || original === 0) return menge
    const scaled = original * factor
    const rounded = Math.abs(scaled - Math.round(scaled)) < 0.05 ? Math.round(scaled) : Math.round(scaled * 10) / 10
    return String(rounded).replace('.', ',') + menge.slice(match[1].length)
  }
  return {
    ...recipe,
    personenAnzahl: newPersonCount,
    zutaten: recipe.zutaten.map(z => ({ ...z, menge: scaleAmount(z.menge) })),
  }
}

export function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]/g, '')
}

export function findInRezeptbuch(gerName: string, entries: RezeptbuchEntry[]): RezeptbuchEntry | undefined {
  const normTarget = normalizeForMatch(gerName)
  if (!normTarget) return undefined
  const exact = entries.find(e => normalizeForMatch(e.rezept.name) === normTarget)
  if (exact) return exact
  const containsMatches = entries.filter(e => {
    const normBook = normalizeForMatch(e.rezept.name)
    if (!normBook) return false
    const shorter = normBook.length <= normTarget.length ? normBook : normTarget
    if (shorter.length < 8) return false
    return normBook.includes(normTarget) || normTarget.includes(normBook)
  })
  if (containsMatches.length === 0) return undefined
  return containsMatches.length === 1 ? containsMatches[0] : containsMatches.reduce((b, cur) => {
    const bd = Math.abs(normalizeForMatch(b.rezept.name).length - normTarget.length)
    const cd = Math.abs(normalizeForMatch(cur.rezept.name).length - normTarget.length)
    return cd < bd ? cur : b
  })
}

export async function adjustRecipe(
  existing: Rezept,
  wunsch: string,
  personCount: number,
  freezerList: string,
  pantryList: string,
  familyPrompt?: string,
  familyMembersForCheck?: { name: string; allergien: string[] }[],
): Promise<{ rezept: Rezept; allergieHinweise: string[] } | null> {
  try {
    const resp = await fetch('/api/recipe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'adjust', gericht: existing.name, existingRezept: existing, wunsch, personCount, familyPrompt, familyMembersForCheck }),
    })
    if (!resp.ok) throw new Error('HTTP error')
    const data = await resp.json()
    const rezept = data.rezept as Rezept
    if (!rezept || !Array.isArray(rezept.zutaten)) throw new Error('Invalid response')
    return { rezept, allergieHinweise: (data.allergieHinweise as string[]) ?? [] }
  } catch {
    return null
  }
}

export async function getRecipeForDish(
  gericht: string,
  emoji: string,
  freezerList: string,
  pantryList: string,
  familyPrompt?: string,
  personCount?: number,
  familyMembersForCheck?: { name: string; allergien: string[] }[],
  mahlzeitTyp?: 'leicht' | 'normal',
  rezeptbuchEntries?: RezeptbuchEntry[],
  gangTyp?: GangTyp,
): Promise<Rezept | null> {
  const bookEntry = rezeptbuchEntries?.length ? findInRezeptbuch(gericht, rezeptbuchEntries) : undefined
  if (bookEntry) {
    const bookRecipe = { ...bookEntry.rezept, quelle: 'rezeptbuch' as string }
    const rescaled = personCount !== undefined && (bookRecipe.personenAnzahl ?? 4) !== personCount
      ? rescaleRecipeLocally(bookRecipe, personCount)
      : bookRecipe
    const withPc: Rezept = { ...rescaled, personenAnzahl: personCount ?? rescaled.personenAnzahl }
    if (familyMembersForCheck?.length) {
      const issues = checkAllergens(withPc, familyMembersForCheck)
      if (issues.length > 0) {
        const wunsch = `Passe das Rezept an: ${issues.map(i => `${i.person}: ${i.allergen} (Zutat: ${i.zutat})`).join(', ')}`
        const result = await adjustRecipe(withPc, wunsch, personCount ?? (withPc.personenAnzahl ?? 4), freezerList, pantryList, familyPrompt, familyMembersForCheck)
        if (result) return { ...result.rezept, personenAnzahl: personCount ?? withPc.personenAnzahl, quelle: 'rezeptbuch' as string }
      }
    }
    return withPc
  }
  return generateRecipe(gericht, emoji, freezerList, pantryList, familyPrompt, personCount, familyMembersForCheck, mahlzeitTyp, gangTyp)
}

const WOCHENTAGE_ORDER = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag']
const FRESHNESS_PATTERNS = ['fisch', 'hack', 'mett', 'tatar', 'petersilie', 'basilikum', 'schnittlauch', 'dill', 'koriander', 'minze']

export function applySwap(
  weekPlan: WeekPlanEntry[],
  tag1: string, slot1: WochenSlot,
  tag2: string, slot2: WochenSlot,
  chef1Override?: Chef,
  chef2Override?: Chef,
): WeekPlanEntry[] {
  const e1 = weekPlan.find(e => e.tag === tag1 && e.slot === slot1)
  const e2 = weekPlan.find(e => e.tag === tag2 && e.slot === slot2)
  if (!e1 || !e2) return weekPlan
  return weekPlan.map(e => {
    if (e.tag === tag1 && e.slot === slot1) return { ...e2, tag: tag1, slot: slot1, chef: chef1Override ?? e2.chef }
    if (e.tag === tag2 && e.slot === slot2) return { ...e1, tag: tag2, slot: slot2, chef: chef2Override ?? e1.chef }
    return e
  })
}

export function checkAllergiesForSwap(
  rezept: Rezept,
  fromTag: string,
  fromSlot: WochenSlot,
  toTag: string,
  toSlot: WochenSlot,
  members: FamilyMember[],
  attendance: DayAttendance[],
): string[] {
  const allChefs = members.map(m => m.id as Chef)
  const fromDay = getAttendanceForDay(attendance, fromTag, allChefs)
  const toDay = getAttendanceForDay(attendance, toTag, allChefs)
  const fromAnwesend = fromSlot === 'Mittag' ? fromDay.mittagAnwesend : fromDay.abendAnwesend
  const toAnwesend = toSlot === 'Mittag' ? toDay.mittagAnwesend : toDay.abendAnwesend
  const newlyPresent = toAnwesend.filter(c => !fromAnwesend.includes(c))
  const warnings: string[] = []
  for (const member of members) {
    if (!newlyPresent.includes(member.id as Chef)) continue
    if (!member.allergien || member.allergien.length === 0) continue
    const hasAdaptation = rezept.zutaten.some(z => z.fuer === member.id || z.fuer === member.name)
    if (!hasAdaptation) warnings.push(`${member.name} (${member.allergien.join(', ')})`)
  }
  return warnings
}

export function checkFreshnessWarning(rezept: Rezept, fromTag: string, toTag: string): boolean {
  const fromIdx = WOCHENTAGE_ORDER.indexOf(fromTag)
  const toIdx = WOCHENTAGE_ORDER.indexOf(toTag)
  if (fromIdx < 0 || toIdx < 0 || toIdx - fromIdx < 2) return false
  return rezept.zutaten.some(z =>
    FRESHNESS_PATTERNS.some(p => z.name.toLowerCase().includes(p))
  )
}

export async function loadMissingRecipes(
  entries: WeekPlanEntry[],
  store: Record<string, Rezept>,
  freezerList: string,
  pantryList: string,
  familyPrompt: string,
  getPersonCount?: (tag: string, slot: WochenSlot) => number,
  familyMembersForCheck?: { name: string; allergien: string[] }[],
  onProgress?: (done: number, total: number) => void,
  rezeptbuchEntries?: RezeptbuchEntry[],
): Promise<Record<string, Rezept>> {
  const result: Record<string, Rezept> = { ...store }
  // Alle Einträge pro Gericht sammeln für Fan-out; KI-Aufruf nur für erste Occurrence (Punkt 4)
  const entriesByGericht = new Map<string, WeekPlanEntry[]>()
  const seen = new Set<string>()
  const missing = entries.filter(e => {
    const slotK = `${e.tag}-${e.slot}`
    const slotEntry = result[slotK] as Rezept | undefined
    const slotMatchesGericht = !slotEntry?.fuerGericht || slotEntry.fuerGericht === e.gericht
    if (slotMatchesGericht && isFullRecipe(slotEntry)) return false  // Slot bereits voll
    if (!entriesByGericht.has(e.gericht)) entriesByGericht.set(e.gericht, [])
    entriesByGericht.get(e.gericht)!.push(e)
    if (seen.has(e.gericht)) return false  // KI-Aufruf dedupliziert, Fan-out passiert unten
    seen.add(e.gericht)
    return true
  })
  const total = missing.length
  let done = 0
  const CONCURRENCY = 3
  for (let i = 0; i < missing.length; i += CONCURRENCY) {
    const batch = missing.slice(i, i + CONCURRENCY)
    await Promise.all(batch.map(async e => {
      const personCount = getPersonCount ? getPersonCount(e.tag, e.slot) : undefined
      // Kostenschutz: Wenn Name-Key schon ein volles Rezept hat, kein KI-Aufruf nötig
      const existingName = result[e.gericht]
      if (isFullRecipe(existingName)) {
        for (const dup of (entriesByGericht.get(e.gericht) ?? [e])) {
          result[`${dup.tag}-${dup.slot}`] = { ...existingName!, fuerGericht: e.gericht }
        }
        result[e.gericht] = existingName!
        done++
        onProgress?.(done, total)
        return
      }
      const r = await getRecipeForDish(e.gericht, e.emoji, freezerList, pantryList, familyPrompt, personCount, familyMembersForCheck, e.mahlzeitTyp as 'leicht' | 'normal' | undefined, rezeptbuchEntries ?? [])
      // Retry: bei API_truncated kein weiterer Versuch (würde wieder kürzen)
      const shouldRetry = !r && getLastRecipeErrorCode() !== 'truncated'
      const toStore = r ?? (shouldRetry ? await generateRecipe(e.gericht, e.emoji, freezerList, pantryList, familyPrompt, personCount, familyMembersForCheck, e.mahlzeitTyp as 'leicht' | 'normal' | undefined) : null)
      if (toStore) {
        const loaded: Rezept = {
          ...toStore,
          personenAnzahl: personCount ?? toStore.personenAnzahl,
          ersetzteZutaten: toStore.ersetzteZutaten?.length ? toStore.ersetzteZutaten : (store[e.gericht]?.ersetzteZutaten ?? []),
        }
        result[e.gericht] = loaded
        // Fan-out: alle Slot-Keys für dieses Gericht befüllen (beide Einträge bei Duplikat)
        for (const dup of (entriesByGericht.get(e.gericht) ?? [e])) {
          result[`${dup.tag}-${dup.slot}`] = { ...loaded, fuerGericht: e.gericht }
        }
      }
      done++
      onProgress?.(done, total)
    }))
  }
  return result
}

// Session-level Sperre: verhindert parallele API-Aufrufe für dasselbe Gericht
// (z. B. wenn FamilyPlateApp-Start und Einkauf-Tab gleichzeitig feuern)
const _recipesInFlight = new Set<string>()

/** Gibt alle Plan-Einträge zurück, für die noch kein vollständiges Rezept vorliegt.
 *  Ausschlussliste: leeres Gericht, Reste:*, quelle=gefriertruhe/kuehlschrank,
 *  eigenesEssen-Slots, vergangene Tage (wenn fromToday).
 *  Dasselbe Gericht an mehreren Slots wird mehrfach zurückgegeben (Punkt 4);
 *  loadMissingRecipes dedupliziert den KI-Aufruf intern. */
export function getMissingPlanEntries(
  entries: WeekPlanEntry[],
  mealsData: Record<string, Rezept>,
  options?: { fromToday?: boolean },
): WeekPlanEntry[] {
  let todayIdx = -1
  if (options?.fromToday) {
    const todayTag = WOCHENTAGE_ORDER[(new Date().getDay() + 6) % 7]
    todayIdx = WOCHENTAGE_ORDER.indexOf(todayTag)
  }
  return entries.filter(e => {
    if (!e.gericht || e.gericht.startsWith('Reste:')) return false
    if (e.quelle === 'gefriertruhe' || e.quelle === 'kuehlschrank') return false
    if (e.eigenesEssen && Object.keys(e.eigenesEssen).length > 0) return false
    if (todayIdx >= 0 && WOCHENTAGE_ORDER.indexOf(e.tag) < todayIdx) return false
    // Nur Slot-Key prüfen; kein Fallback auf Name-Key (verhindert falsches "schon vorhanden")
    const slotEntry = mealsData[`${e.tag}-${e.slot}`]
    const slotMatchesGericht = !slotEntry?.fuerGericht || slotEntry.fuerGericht === e.gericht
    return !isFullRecipe(slotMatchesGericht ? slotEntry : undefined)
  })
}

/** Gemeinsame Funktion für FamilyPlateApp und EinkaufScreen:
 *  Findet fehlende Rezepte, lädt sie nach, aktualisiert Shopping-Liste (nur betroffene Gerichte),
 *  speichert via callbacks.onSave und meldet Fehler via callbacks.onFailed.
 *  Session-Level-Lock verhindert doppelte API-Aufrufe. */
export async function ensureMissingRecipes(
  plan: WeekPlanEntry[],
  mealsData: Record<string, Rezept>,
  shoppingList: ShoppingItem[],
  options: {
    freezerList: string
    pantryList: string
    familyPrompt: string
    getPersonCount?: (tag: string, slot: WochenSlot) => number
    allergenCheckMembers?: { name: string; allergien: string[] }[]
    rezeptbuchEntries?: RezeptbuchEntry[]
    fromToday?: boolean
    isNextWeek?: boolean
  },
  callbacks: {
    onProgress: (done: number, total: number) => void
    onSave: (updatedMeals: Record<string, Rezept>, updatedList: ShoppingItem[]) => Promise<void>
    onFailed: (gerichtNames: string[]) => void
    onLockFiltered?: (started: number) => void
  },
): Promise<void> {
  const missing = getMissingPlanEntries(plan, mealsData, { fromToday: options.fromToday })
  // Nur Gerichte laden, die nicht bereits in einem anderen Aufruf in Arbeit sind
  const toLoad = missing.filter(e => !_recipesInFlight.has(e.gericht))
  if (toLoad.length === 0) return

  // Cross-Device-Lock: Gerichte überspringen, die ein anderes Gerät gerade generiert (< 70 s)
  let freshForLock: Record<string, Rezept> = {}
  try { freshForLock = await fetchFreshMealsData() } catch {}
  const lockNow = Date.now()
  const unlockedToLoad = toLoad.filter(e => {
    const lock = freshForLock[`__gen:${e.gericht}`] as (Rezept & { generatedAt?: string }) | undefined
    if (lock?.name === '__generating' && lock.generatedAt) {
      const age = lockNow - new Date(lock.generatedAt).getTime()
      if (age < 70_000) return false
    }
    return true
  })
  if (unlockedToLoad.length > 0) {
    const lockSentinel = { name: '__generating', emoji: '', zutaten: [], schritte: [], minuten: 0, schwierigkeit: '', generatedAt: new Date().toISOString() } as unknown as Rezept
    const withLocks = { ...freshForLock }
    for (const e of unlockedToLoad) withLocks[`__gen:${e.gericht}`] = lockSentinel
    await saveMealsDataOnly(withLocks).catch(() => {})
  }
  callbacks.onLockFiltered?.(unlockedToLoad.length)
  if (unlockedToLoad.length === 0) return

  for (const e of unlockedToLoad) _recipesInFlight.add(e.gericht)
  try {
    callbacks.onProgress(0, unlockedToLoad.length)
    const rawUpdated = await loadMissingRecipes(
      unlockedToLoad,
      mealsData,
      options.freezerList,
      options.pantryList,
      options.familyPrompt,
      options.getPersonCount,
      options.allergenCheckMembers,
      callbacks.onProgress,
      options.rezeptbuchEntries,
    )
    const full = migrateMealsDataAddSlotKeys(plan, rawUpdated)

    // Shopping-Liste: nur für neu geladene Gerichte neu schreiben
    let newList = shoppingList
    const failedNames: string[] = []
    for (const e of unlockedToLoad) {
      const r = full[`${e.tag}-${e.slot}`] ?? full[e.gericht]
      if (r && isFullRecipe(r)) {
        newList = rewriteShoppingItemsForDish(newList, e, r, options.isNextWeek ?? false)
      } else {
        failedNames.push(e.gericht)
      }
    }

    // onSave nur wenn mindestens ein Rezept tatsächlich geladen wurde (nie alten Stand überschreiben)
    if (failedNames.length < unlockedToLoad.length) {
      await callbacks.onSave(full, newList)
    }
    if (failedNames.length > 0) callbacks.onFailed(failedNames)
  } finally {
    for (const e of unlockedToLoad) _recipesInFlight.delete(e.gericht)
  }
}

/** Repariert Slot-Stubs, die einen Name-Key mit vollem Rezept haben.
 *  Schreibt Slot-Key ← Name-Key-Rezept + fuerGericht, aktualisiert Einkaufsliste.
 *  Gibt changed:false zurück wenn nichts zu tun – Caller spart DB-Write. */
export function repairStubSlots(
  plan: WeekPlanEntry[],
  mealsData: Record<string, Rezept>,
  shoppingList: ShoppingItem[],
  isNextWeek: boolean,
): { mealsData: Record<string, Rezept>; shoppingList: ShoppingItem[]; changed: boolean } {
  const result = { ...mealsData }
  const repaired: WeekPlanEntry[] = []
  for (const entry of plan) {
    const slotK = `${entry.tag}-${entry.slot}`
    const slotRecipe = result[slotK]
    const nameRecipe = result[entry.gericht]
    // Slot fehlt oder ist Stub für genau dieses Gericht, Name-Key hat volles Rezept
    const slotIsStub = !slotRecipe ||
      (slotRecipe.schritte.length === 0 && (slotRecipe.fuerGericht === entry.gericht || !slotRecipe.fuerGericht))
    if (slotIsStub && isFullRecipe(nameRecipe as Rezept | undefined)) {
      result[slotK] = { ...nameRecipe!, fuerGericht: entry.gericht }
      repaired.push(entry)
    }
  }
  if (repaired.length === 0) return { mealsData, shoppingList, changed: false }
  let newSl = shoppingList
  for (const entry of repaired) {
    const r = result[`${entry.tag}-${entry.slot}`]
    if (r) newSl = rewriteShoppingItemsForDish(newSl, entry, r, isNextWeek)
  }
  console.info(`[repairStubSlots] ${isNextWeek ? 'NW' : 'KW'}: ${plan.length} Einträge geprüft, ${repaired.length} Stubs repariert${repaired.length > 0 ? ': ' + repaired.map(e => `${e.tag}-${e.slot}`).join(', ') : ''}`)
  return { mealsData: result, shoppingList: newSl, changed: true }
}
