import { supabase, getFamilyId } from './supabase'
import type { BesondererTag, BesondererTagMahlzeit, BesondererGang, BesondererGast, Chef, Rezept, RezeptbuchEntry, FamilyMember, GangTyp } from './state'
import { getRecipeForDish, isFullRecipe, rescaleRecipeLocally } from './mealLogic'
import { checkAllergens } from './allergenCheck'
import { fixAllergenPairQuantities } from './allergenUtils'

export async function loadSpecialDays(): Promise<BesondererTag[]> {
  const { data, error } = await supabase
    .from('special_days')
    .select('id, datum, name, emoji, mahlzeiten, festgemacht, created_by, created_at')
    .eq('family_id', getFamilyId())
    .order('datum', { ascending: true })
  if (error || !data) return []
  return data.map(row => ({
    id: row.id as string,
    datum: row.datum as string,
    name: row.name as string,
    emoji: row.emoji as string,
    mahlzeiten: (row.mahlzeiten as BesondererTagMahlzeit[]) ?? [],
    festgemacht: (row.festgemacht as boolean) ?? false,
    createdBy: row.created_by as Chef,
    createdAt: row.created_at as string,
  }))
}

export async function saveSpecialDay(tag: BesondererTag): Promise<void> {
  console.info('[saveSpecialDay] upsert', tag.id, tag.name, new Date().toISOString())
  await supabase.from('special_days').upsert({
    id: tag.id,
    family_id: getFamilyId(),
    datum: tag.datum,
    name: tag.name,
    emoji: tag.emoji,
    mahlzeiten: tag.mahlzeiten,
    festgemacht: tag.festgemacht,
    created_by: tag.createdBy,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' })
}

// Liest frischen Stand aus der DB, ersetzt nur einen Gang atomisch (Schutz vor Überschreiben beim gleichzeitigen Bearbeiten)
export async function saveGang(
  tagId: string,
  mahlzeitTyp: 'Frühstück' | 'Mittag' | 'Abend',
  gang: BesondererGang,
): Promise<void> {
  console.info('[saveSpecialDay] saveGang', tagId, mahlzeitTyp, gang.typ, new Date().toISOString())
  const { data, error } = await supabase
    .from('special_days')
    .select('mahlzeiten')
    .eq('id', tagId)
    .eq('family_id', getFamilyId())
    .single()
  if (error || !data) {
    console.error('[saveGang] Laden fehlgeschlagen', error)
    return
  }
  const mahlzeiten = (data.mahlzeiten as BesondererTagMahlzeit[]) ?? []
  const updated = mahlzeiten.map(m => {
    if (m.typ !== mahlzeitTyp) return m
    return { ...m, gaenge: m.gaenge.map(g => g.id === gang.id ? gang : g) }
  })
  await supabase.from('special_days')
    .update({ mahlzeiten: updated, updated_at: new Date().toISOString() })
    .eq('id', tagId)
    .eq('family_id', getFamilyId())
}

export async function deleteSpecialDay(id: string): Promise<void> {
  await supabase.from('special_days').delete().eq('id', id).eq('family_id', getFamilyId())
}

function buildGaenge(typ: 'Frühstück' | 'Mittag' | 'Abend'): BesondererGang[] {
  if (typ === 'Frühstück') {
    return [{ id: crypto.randomUUID(), typ: 'fruehstueck' as GangTyp, aktiv: true }]
  }
  return [
    { id: crypto.randomUUID(), typ: 'vorspeise' as GangTyp, aktiv: false },
    { id: crypto.randomUUID(), typ: 'hauptgericht' as GangTyp, aktiv: true },
    { id: crypto.randomUUID(), typ: 'dessert' as GangTyp, aktiv: false },
  ]
}

export function buildDefaultMahlzeiten(memberIds: Chef[]): BesondererTagMahlzeit[] {
  return [
    { typ: 'Frühstück', aktiv: false, anwesend: memberIds, gaeste: [], gaenge: buildGaenge('Frühstück') },
    { typ: 'Mittag', aktiv: true, anwesend: memberIds, gaeste: [], gaenge: buildGaenge('Mittag') },
    { typ: 'Abend', aktiv: true, anwesend: memberIds, gaeste: [], gaenge: buildGaenge('Abend') },
  ]
}

/** Hilfsfunktion: anwesende Familie + Gäste als Allergen-Liste aufbauen */
export function buildPresentMembersForMahlzeit(
  mahlzeit: { anwesend: Chef[]; gaeste: BesondererGast[] },
  members: FamilyMember[],
): { name: string; allergien: string[] }[] {
  const familyPersons = mahlzeit.anwesend
    .map(id => members.find(m => m.id === id))
    .filter((m): m is FamilyMember => !!m)
    .map(m => ({ name: m.name, allergien: m.allergien }))
  const guestPersons = mahlzeit.gaeste.map((g, i) => ({
    name: g.name?.trim() || `Gast ${i + 1}`,
    allergien: g.allergien,
  }))
  return [...familyPersons, ...guestPersons]
}

/** Skaliert ein Rezept auf neue Personenzahl und prüft Allergene ohne KI.
 *  Gibt ungelöste Personennamen zurück → Hinweis „⚠️ Nicht angepasst für …" */
export function adaptRezeptForPersons(
  recipe: Rezept,
  personCount: number,
  presentMembers: { name: string; allergien: string[] }[],
): { recipe: Rezept; unresolvedPersons: string[] } {
  const scaled = rescaleRecipeLocally(recipe, personCount)
  const { zutaten: fixedZutaten } = fixAllergenPairQuantities(scaled.zutaten, personCount)
  const fixedRecipe: Rezept = { ...scaled, zutaten: fixedZutaten, personenAnzahl: personCount }
  const allergenPersons = presentMembers.filter(m => m.allergien.length > 0)
  const issues = allergenPersons.length > 0 ? checkAllergens(fixedRecipe, allergenPersons) : []
  const unresolvedPersons = [...new Set(issues.map(i => i.person))]
  return { recipe: fixedRecipe, unresolvedPersons }
}

export const GANG_LABEL: Record<GangTyp, string> = {
  fruehstueck: 'Frühstück',
  vorspeise: 'Vorspeise',
  hauptgericht: 'Hauptgericht',
  dessert: 'Dessert',
}

export async function festmachenSpecialDay(
  tag: BesondererTag,
  options: {
    freezerList: string
    pantryList: string
    rezeptbuchEntries: RezeptbuchEntry[]
    familyMembers: FamilyMember[]
    familyPrompt: string
  },
  callbacks: {
    onProgress: (done: number, total: number) => void
    onFailed: (gangNames: string[]) => void
  },
): Promise<BesondererTag> {
  type GangJob = {
    mahlzeitTyp: 'Frühstück' | 'Mittag' | 'Abend'
    gangId: string
    gericht: string
    emoji: string
    personCount: number
    persons: { name: string; allergien: string[] }[]
    gangTyp: GangTyp
  }

  const jobs: GangJob[] = []

  for (const mahlzeit of tag.mahlzeiten) {
    if (!mahlzeit.aktiv) continue

    const familyPersons = mahlzeit.anwesend
      .map(id => options.familyMembers.find(m => m.id === id))
      .filter((m): m is FamilyMember => !!m)
      .map(m => ({ name: m.name, allergien: m.allergien }))

    const guestPersons = mahlzeit.gaeste.map((g, i) => ({
      name: g.name && g.name.trim() ? g.name.trim() : `Gast ${i + 1}`,
      allergien: g.allergien,
    }))

    const persons = [...familyPersons, ...guestPersons]
    const personCount = persons.length || 1

    for (const gang of mahlzeit.gaenge) {
      if (!gang.aktiv || !gang.gericht || !gang.chef) continue
      if (isFullRecipe(gang.rezept as Rezept | undefined)) continue
      jobs.push({
        mahlzeitTyp: mahlzeit.typ,
        gangId: gang.id,
        gericht: gang.gericht,
        emoji: gang.emoji ?? '🍽',
        personCount,
        persons,
        gangTyp: gang.typ,
      })
    }
  }

  const total = jobs.length
  if (total === 0) {
    const updated = { ...tag, festgemacht: true }
    await saveSpecialDay(updated)
    return updated
  }

  callbacks.onProgress(0, total)
  let done = 0

  const rezeptMap = new Map<string, Rezept>()
  const failedNames: string[] = []

  const CONCURRENCY = 3
  for (let i = 0; i < jobs.length; i += CONCURRENCY) {
    const batch = jobs.slice(i, i + CONCURRENCY)
    await Promise.all(batch.map(async job => {
      const allergenPersons = job.persons.filter(p => p.allergien.length > 0)
      const r = await getRecipeForDish(
        job.gericht,
        job.emoji,
        options.freezerList,
        options.pantryList,
        options.familyPrompt,
        job.personCount,
        allergenPersons.length > 0 ? job.persons : undefined,
        undefined,
        options.rezeptbuchEntries,
        job.gangTyp,
      )
      if (r) {
        rezeptMap.set(job.gangId, { ...r, personenAnzahl: job.personCount })
      } else {
        failedNames.push(job.gericht)
      }
      done++
      callbacks.onProgress(done, total)
    }))
  }

  const updatedMahlzeiten = tag.mahlzeiten.map(mahlzeit => ({
    ...mahlzeit,
    gaenge: mahlzeit.gaenge.map(gang => {
      const r = rezeptMap.get(gang.id)
      return r ? { ...gang, rezept: r } : gang
    }),
  }))

  const updated: BesondererTag = {
    ...tag,
    mahlzeiten: updatedMahlzeiten,
    festgemacht: failedNames.length === 0,
  }

  await saveSpecialDay(updated)
  if (failedNames.length > 0) callbacks.onFailed(failedNames)
  return updated
}
