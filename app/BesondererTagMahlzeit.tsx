'use client'
import type { BesondererTagMahlzeit, BesondererGast, BesondererGang, Chef, FamilyMember } from '../lib/state'
import { canEditBesonderenTag } from '../lib/wochenUtils'
import { buildMemberCfg, DEFAULT_MEMBERS } from '../lib/familyLogic'
import { adjustRecipe } from '../lib/mealLogic'
import { getFreezerListString, getPantryListString } from '../lib/freezerLogic'
import BesondererTagGast from './BesondererTagGast'
import BesondererTagGang from './BesondererTagGang'
import { useState } from 'react'
import type { FreezerItem, PantryItem, RezeptbuchEntry } from '../lib/state'

interface Props {
  mahlzeit: BesondererTagMahlzeit
  currentUser: Chef
  canEditSettings: boolean
  members: FamilyMember[]
  freezerItems: FreezerItem[]
  pantryItems: PantryItem[]
  familyPrompt: string
  rezeptbuchEntries: RezeptbuchEntry[]
  festmachenLoading: boolean
  festmachenFailed: string[]
  onChange: (updated: BesondererTagMahlzeit) => void
  onOpenRezeptbuch: (gangId: string) => void
  onRetryFestmachen: () => void
}

export default function BesondererTagMahlzeit({
  mahlzeit, currentUser, canEditSettings, members, freezerItems, pantryItems, familyPrompt, rezeptbuchEntries,
  festmachenLoading, festmachenFailed, onChange, onOpenRezeptbuch, onRetryFestmachen,
}: Props) {
  const [anpassenLoading, setAnpassenLoading] = useState<string | null>(null) // gangId

  const isOrg = canEditBesonderenTag(canEditSettings)
  const CFG = buildMemberCfg(members.length ? members : DEFAULT_MEMBERS)

  const MAHLZEIT_EMOJI: Record<string, string> = { 'Frühstück': '🌅', Mittag: '☀️', Abend: '🌙' }

  function updateGang(gangId: string, updated: BesondererGang) {
    onChange({ ...mahlzeit, gaenge: mahlzeit.gaenge.map(g => g.id === gangId ? updated : g) })
  }

  function updateGaeste(gaeste: BesondererGast[]) {
    onChange({ ...mahlzeit, gaeste })
  }

  function toggleAnwesend(id: Chef) {
    const has = mahlzeit.anwesend.includes(id)
    onChange({ ...mahlzeit, anwesend: has ? mahlzeit.anwesend.filter(a => a !== id) : [...mahlzeit.anwesend, id] })
  }

  function addGast() {
    const newGast: BesondererGast = { id: crypto.randomUUID(), allergien: [] }
    console.info('[addGast]', { mahlzeit: mahlzeit.typ, gaeste: mahlzeit.gaeste.length + 1, newId: newGast.id })
    updateGaeste([...mahlzeit.gaeste, newGast])
  }

  async function handleAnpassen(gangId: string, wunsch: string) {
    const gang = mahlzeit.gaenge.find(g => g.id === gangId)
    if (!gang?.rezept || !gang.gericht) return
    setAnpassenLoading(gangId)
    try {
      const personCount = mahlzeit.anwesend.length + mahlzeit.gaeste.length || 1
      const allergenPersons = [
        ...mahlzeit.anwesend.map(id => members.find(m => m.id === id)).filter(Boolean as unknown as <T>(x: T | undefined) => x is T).map(m => ({ name: m.name, allergien: m.allergien })),
        ...mahlzeit.gaeste.map((g, i) => ({ name: g.name ?? `Gast ${i + 1}`, allergien: g.allergien })),
      ]
      const result = await adjustRecipe(
        gang.rezept,
        wunsch,
        personCount,
        getFreezerListString(freezerItems),
        getPantryListString(pantryItems),
        familyPrompt,
        allergenPersons.length > 0 ? allergenPersons : undefined,
      )
      if (result) {
        updateGang(gangId, { ...gang, rezept: { ...result.rezept, personenAnzahl: personCount } })
      }
    } finally {
      setAnpassenLoading(null)
    }
  }

  // Personenzahl-Label: "4 Personen (3 Familie + 1 Gast)" (Bug 1)
  const familyCount = mahlzeit.anwesend.length
  const guestCount = mahlzeit.gaeste.length
  const totalCount = familyCount + guestCount
  const countLabel = (() => {
    if (totalCount === 0) return '0 Personen'
    const parts: string[] = []
    if (familyCount > 0) parts.push(`${familyCount} Familie`)
    if (guestCount > 0) parts.push(`${guestCount} Gast${guestCount !== 1 ? '' : ''}`)
    return `${totalCount} Person${totalCount !== 1 ? 'en' : ''}${parts.length > 0 ? ` (${parts.join(' + ')})` : ''}`
  })()

  return (
    <div style={{
      border: `1px solid ${mahlzeit.aktiv ? '#E5E7EB' : '#F3F4F6'}`,
      borderRadius: 12,
      marginTop: 10,
      overflow: 'hidden',
    }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', background: mahlzeit.aktiv ? '#F9FAFB' : '#F3F4F6' }}>
        {isOrg ? (
          <button
            onClick={() => onChange({ ...mahlzeit, aktiv: !mahlzeit.aktiv })}
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, padding: 0 }}
          >
            {mahlzeit.aktiv ? '☑' : '☐'}
          </button>
        ) : (
          <span style={{ fontSize: 18 }}>{mahlzeit.aktiv ? '☑' : '☐'}</span>
        )}
        <span style={{ fontSize: 16 }}>{MAHLZEIT_EMOJI[mahlzeit.typ]}</span>
        <span style={{ fontSize: 14, fontWeight: 700, color: '#111' }}>{mahlzeit.typ}</span>
        {mahlzeit.aktiv && (
          <span style={{ fontSize: 11, color: '#6B7280', marginLeft: 'auto' }}>
            {countLabel}
          </span>
        )}
      </div>

      {mahlzeit.aktiv && (
        <div style={{ padding: '10px 14px 14px' }}>

          {/* Anwesenheit – mit ☑/☐ vor Name (Bug 1) */}
          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 11, color: '#6B7280', fontWeight: 600, marginBottom: 6, textTransform: 'uppercase', letterSpacing: '.3px' }}>Anwesenheit</div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {members.map(m => {
                const present = mahlzeit.anwesend.includes(m.id as Chef)
                return (
                  <button
                    key={m.id}
                    onClick={() => isOrg && toggleAnwesend(m.id as Chef)}
                    style={{
                      padding: '4px 10px', fontSize: 12,
                      border: `1px solid ${present ? (CFG[m.id]?.c ?? '#1D9E75') : '#E5E7EB'}`,
                      borderRadius: 20,
                      background: present ? '#F0FDF4' : '#fff',
                      color: present ? (CFG[m.id]?.c ?? '#065F46') : '#9CA3AF',
                      cursor: isOrg ? 'pointer' : 'default',
                      fontWeight: present ? 600 : 400,
                    }}
                  >
                    {present ? '☑' : '☐'} {m.name}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Gäste */}
          <div style={{ marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ fontSize: 11, color: '#6B7280', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.3px' }}>
                Gäste {mahlzeit.gaeste.length > 0 ? `(${mahlzeit.gaeste.length})` : ''}
              </span>
              {isOrg && (
                <button
                  onClick={addGast}
                  style={{ fontSize: 12, color: '#1D9E75', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 6px' }}
                >
                  + Gast
                </button>
              )}
            </div>
            {mahlzeit.gaeste.map((g, i) => (
              <BesondererTagGast
                key={g.id}
                gast={g}
                index={i}
                onChange={updated => updateGaeste(mahlzeit.gaeste.map(x => x.id === updated.id ? updated : x))}
                onDelete={() => updateGaeste(mahlzeit.gaeste.filter(x => x.id !== g.id))}
              />
            ))}
          </div>

          {/* Gänge */}
          <div>
            <div style={{ fontSize: 11, color: '#6B7280', fontWeight: 600, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '.3px' }}>Gänge</div>
            {mahlzeit.gaenge.map(gang => {
              const hasRecipe = !!(gang.rezept?.zutaten?.length || gang.rezept?.schritte?.length)
              return (
                <BesondererTagGang
                  key={gang.id}
                  gang={gang}
                  currentUser={currentUser}
                  canEditSettings={canEditSettings}
                  members={members}
                  onChange={updated => updateGang(gang.id, updated)}
                  onOpenRezeptbuch={() => onOpenRezeptbuch(gang.id)}
                  onAnpassen={wunsch => handleAnpassen(gang.id, wunsch)}
                  anpassenLoading={anpassenLoading === gang.id}
                  rezeptLoading={festmachenLoading && gang.aktiv && !!gang.gericht && !hasRecipe}
                  rezeptFailed={festmachenFailed.includes(gang.gericht ?? '')}
                  onRetryFestmachen={onRetryFestmachen}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
