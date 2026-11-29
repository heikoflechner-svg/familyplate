'use client'
import { useState, useEffect } from 'react'
import type { BesondererTag, BesondererTagMahlzeit, BesondererGang, Chef, FamilyMember, RezeptbuchEntry, FreezerItem, PantryItem } from '../lib/state'
import { canEditBesonderenTag } from '../lib/wochenUtils'
import { buildFamilyPrompt } from '../lib/familyLogic'
import { getFreezerListString, getPantryListString } from '../lib/freezerLogic'
import { saveSpecialDay, saveGang, festmachenSpecialDay } from '../lib/specialDaysLogic'
import BesondererTagMahlzeitKomp from './BesondererTagMahlzeit'
import RezeptbuchScreen, { type RezeptSelection } from './RezeptbuchScreen'

interface Props {
  tag: BesondererTag
  currentUser: Chef
  canEditSettings: boolean
  members: FamilyMember[]
  freezerItems: FreezerItem[]
  pantryItems: PantryItem[]
  rezeptbuchEntries: RezeptbuchEntry[]
  onBack: () => void
  onChange: (updated: BesondererTag) => void
  onDelete: () => void
}

export default function BesondererTagEditor({
  tag, currentUser, canEditSettings, members, freezerItems, pantryItems, rezeptbuchEntries, onBack, onChange, onDelete,
}: Props) {
  const [local, setLocal] = useState<BesondererTag>(tag)
  const [festmachenLoading, setFestmachenLoading] = useState(false)
  const [festmachenProgress, setFestmachenProgress] = useState<{ done: number; total: number } | null>(null)
  const [festmachenFailed, setFestmachenFailed] = useState<string[]>([])
  const [rezeptbuchPicker, setRezeptbuchPicker] = useState<{ mahlzeitTyp: 'Frühstück' | 'Mittag' | 'Abend'; gangId: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const isOrg = canEditBesonderenTag(canEditSettings)
  const familyPrompt = buildFamilyPrompt(members)

  // Bug 3e: Status aller Gänge beim Öffnen loggen
  useEffect(() => {
    for (const mahlzeit of local.mahlzeiten) {
      for (const gang of mahlzeit.gaenge) {
        console.info('[specialDayStatus]', {
          tagId: local.id,
          tagName: local.name,
          mahlzeit: mahlzeit.typ,
          gangId: gang.id,
          typ: gang.typ,
          gericht: gang.gericht ?? null,
          hasChef: !!gang.chef,
          hasRezept: !!(gang.rezept?.zutaten?.length || gang.rezept?.schritte?.length),
        })
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [local.id])

  async function persistMahlzeit(updated: BesondererTag) {
    setLocal(updated)
    onChange(updated)
    setSaving(true)
    try { await saveSpecialDay(updated) } finally { setSaving(false) }
  }

  async function handleMahlzeitChange(mahlzeitTyp: 'Frühstück' | 'Mittag' | 'Abend', updatedMahlzeit: BesondererTagMahlzeit) {
    const updatedTag = { ...local, mahlzeiten: local.mahlzeiten.map(m => m.typ === mahlzeitTyp ? updatedMahlzeit : m) }
    // Wenn nur ein einzelner Gang geändert wurde, Gang-Level-Save für Concurrency-Schutz
    const prevMahlzeit = local.mahlzeiten.find(m => m.typ === mahlzeitTyp)
    const changedGaenge = updatedMahlzeit.gaenge.filter((g, i) => {
      const prev = prevMahlzeit?.gaenge[i]
      return prev && JSON.stringify(g) !== JSON.stringify(prev)
    })
    if (changedGaenge.length === 1 && JSON.stringify(updatedMahlzeit.gaeste) === JSON.stringify(prevMahlzeit?.gaeste) && updatedMahlzeit.anwesend.join() === prevMahlzeit?.anwesend.join()) {
      setLocal(updatedTag)
      onChange(updatedTag)
      setSaving(true)
      try { await saveGang(local.id, mahlzeitTyp, changedGaenge[0]) } finally { setSaving(false) }
    } else {
      await persistMahlzeit(updatedTag)
    }
  }

  function handleOpenRezeptbuch(mahlzeitTyp: 'Frühstück' | 'Mittag' | 'Abend', gangId: string) {
    setRezeptbuchPicker({ mahlzeitTyp, gangId })
  }

  function handleRezeptbuchSelect(sel: RezeptSelection) {
    if (!rezeptbuchPicker) return
    const { mahlzeitTyp, gangId } = rezeptbuchPicker
    const mahlzeit = local.mahlzeiten.find(m => m.typ === mahlzeitTyp)
    if (!mahlzeit) return
    const gang = mahlzeit.gaenge.find(g => g.id === gangId)
    if (!gang) return
    const updatedGang: BesondererGang = { ...gang, gericht: sel.gericht, emoji: sel.emoji, rezept: sel.rezept }
    const updatedMahlzeit = { ...mahlzeit, gaenge: mahlzeit.gaenge.map(g => g.id === gangId ? updatedGang : g) }
    const updatedTag = { ...local, mahlzeiten: local.mahlzeiten.map(m => m.typ === mahlzeitTyp ? updatedMahlzeit : m) }
    setLocal(updatedTag)
    onChange(updatedTag)
    setSaving(true)
    saveGang(local.id, mahlzeitTyp, updatedGang).finally(() => setSaving(false))
    setRezeptbuchPicker(null)
  }

  async function handleFestmachen() {
    if (!isOrg || festmachenLoading) return
    setFestmachenLoading(true)
    setFestmachenFailed([])
    try {
      const result = await festmachenSpecialDay(
        local,
        {
          freezerList: getFreezerListString(freezerItems),
          pantryList: getPantryListString(pantryItems),
          rezeptbuchEntries,
          familyMembers: members,
          familyPrompt,
        },
        {
          onProgress: (done, total) => setFestmachenProgress({ done, total }),
          onFailed: names => setFestmachenFailed(names),
        },
      )
      setLocal(result)
      onChange(result)
      setFestmachenProgress(null)
    } finally {
      setFestmachenLoading(false)
    }
  }

  async function handleDelete() {
    if (!isOrg) return
    if (!confirm(`${local.emoji} ${local.name} wirklich löschen?`)) return
    onDelete()
  }

  // Rezeptbuch-Picker: Vollbild
  if (rezeptbuchPicker) {
    return (
      <RezeptbuchScreen
        entries={rezeptbuchEntries}
        currentUser={currentUser}
        canEditSettings={false}
        members={members}
        mealsData={{}}
        weekPlan={[]}
        weekStart={null}
        attendance={[]}
        onBack={() => setRezeptbuchPicker(null)}
        onMarkGekocht={() => {}}
        selectionSlot={{ tag: 'Besonderer Tag', slot: 'Mittag' }}
        onSelect={handleRezeptbuchSelect}
      />
    )
  }

  const activeMahlzeiten = local.mahlzeiten.filter(m => m.aktiv)
  const totalGaenge = activeMahlzeiten.flatMap(m => m.gaenge.filter(g => g.aktiv && g.gericht && g.chef)).length
  const readyGaenge = activeMahlzeiten.flatMap(m => m.gaenge.filter(g => g.aktiv && g.gericht && g.chef && g.rezept && (g.rezept.zutaten?.length > 0))).length

  return (
    <div className="screen active" style={{ overflowY: 'auto' }}>
      <div className="topbar">
        <button className="back" onClick={onBack}>‹</button>
        <h1 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {local.emoji} {local.name}
        </h1>
        {saving && <span style={{ fontSize: 11, color: '#9CA3AF', marginLeft: 8 }}>…</span>}
      </div>

      <div className="content" style={{ padding: '0 16px 32px' }}>
        {/* Datum */}
        <div style={{ fontSize: 13, color: '#6B7280', marginTop: 14, marginBottom: 4 }}>
          {new Date(local.datum + 'T12:00:00').toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
        </div>

        {/* Festgemacht-Badge */}
        {local.festgemacht && (
          <div style={{ background: '#D1FAE5', border: '1px solid #A7F3D0', borderRadius: 8, padding: '6px 12px', fontSize: 12, color: '#065F46', marginBottom: 10 }}>
            ✅ Tag festgemacht · {readyGaenge}/{totalGaenge} Gänge mit Rezept
          </div>
        )}

        {/* Fehlgeschlagene Rezepte */}
        {festmachenFailed.length > 0 && (
          <div style={{ background: '#FEE2E2', border: '1px solid #FCA5A5', borderRadius: 8, padding: '6px 12px', fontSize: 12, color: '#991B1B', marginBottom: 10 }}>
            ⚠️ Rezepte nicht erstellt: {festmachenFailed.join(', ')}
          </div>
        )}

        {/* Festmachen-Fortschritt */}
        {festmachenLoading && festmachenProgress && (
          <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 8, padding: '8px 12px', fontSize: 12, color: '#1E40AF', marginBottom: 10 }}>
            ⏳ Rezepte werden erstellt… {festmachenProgress.done}/{festmachenProgress.total}
          </div>
        )}

        {/* Mahlzeiten */}
        {local.mahlzeiten.map(mahlzeit => (
          <BesondererTagMahlzeitKomp
            key={mahlzeit.typ}
            mahlzeit={mahlzeit}
            currentUser={currentUser}
            canEditSettings={canEditSettings}
            members={members}
            freezerItems={freezerItems}
            pantryItems={pantryItems}
            familyPrompt={familyPrompt}
            rezeptbuchEntries={rezeptbuchEntries}
            festmachenLoading={festmachenLoading}
            festmachenFailed={festmachenFailed}
            onChange={updated => handleMahlzeitChange(mahlzeit.typ, updated)}
            onOpenRezeptbuch={gangId => handleOpenRezeptbuch(mahlzeit.typ, gangId)}
            onRetryFestmachen={handleFestmachen}
          />
        ))}

        {/* Festmachen-Button */}
        {isOrg && (
          <button
            onClick={handleFestmachen}
            disabled={festmachenLoading}
            style={{
              width: '100%', marginTop: 20, padding: '14px 0', fontSize: 15, fontWeight: 700,
              background: festmachenLoading ? '#E5E7EB' : '#1D9E75', color: festmachenLoading ? '#9CA3AF' : '#fff',
              border: 'none', borderRadius: 14, cursor: festmachenLoading ? 'default' : 'pointer',
            }}
          >
            {festmachenLoading
              ? `⏳ Erstelle Rezepte… ${festmachenProgress ? `${festmachenProgress.done}/${festmachenProgress.total}` : ''}`
              : '✅ Tag festmachen'}
          </button>
        )}

        {isOrg && (
          <button
            onClick={handleDelete}
            style={{ width: '100%', marginTop: 10, padding: '10px 0', fontSize: 13, background: '#FEE2E2', color: '#DC2626', border: 'none', borderRadius: 10, cursor: 'pointer' }}
          >
            Tag löschen
          </button>
        )}
      </div>
    </div>
  )
}
