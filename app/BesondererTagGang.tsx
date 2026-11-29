'use client'
import { useState } from 'react'
import type { BesondererGang, Chef, FamilyMember } from '../lib/state'
import { GANG_LABEL } from '../lib/specialDaysLogic'
import { canEditGang, canEditBesonderenTag } from '../lib/wochenUtils'
import { buildMemberCfg, DEFAULT_MEMBERS } from '../lib/familyLogic'

interface Props {
  gang: BesondererGang
  currentUser: Chef
  canEditSettings: boolean
  members: FamilyMember[]
  onChange: (updated: BesondererGang) => void
  onOpenRezeptbuch: () => void
  onAnpassen: (wunsch: string) => void
  anpassenLoading?: boolean
}

export default function BesondererTagGang({
  gang, currentUser, canEditSettings, members, onChange, onOpenRezeptbuch, onAnpassen, anpassenLoading,
}: Props) {
  const [showIdea, setShowIdea] = useState(false)
  const [ideaInput, setIdeaInput] = useState('')
  const [showAnpassen, setShowAnpassen] = useState(false)
  const [anpassenInput, setAnpassenInput] = useState('')

  const CFG = buildMemberCfg(members.length ? members : DEFAULT_MEMBERS)
  const isOrg = canEditBesonderenTag(canEditSettings)
  const isChef = canEditGang(currentUser, gang.chef)
  const canEdit = isOrg || isChef
  const label = GANG_LABEL[gang.typ]
  const hasRecipe = !!(gang.rezept && (gang.rezept.zutaten?.length > 0 || gang.rezept.schritte?.length > 0))
  const chefName = gang.chef ? (members.find(m => m.id === gang.chef)?.name ?? gang.chef) : null

  function handleIdeaSubmit() {
    const trimmed = ideaInput.trim()
    if (!trimmed) return
    onChange({ ...gang, gericht: trimmed, emoji: '🍽', rezept: undefined })
    setShowIdea(false)
    setIdeaInput('')
  }

  function handleAnpassenSubmit() {
    const trimmed = anpassenInput.trim()
    if (!trimmed) return
    onAnpassen(trimmed)
    setShowAnpassen(false)
    setAnpassenInput('')
  }

  return (
    <div style={{
      border: `1px solid ${gang.aktiv ? '#E5E7EB' : '#F3F4F6'}`,
      borderRadius: 10,
      padding: '10px 12px',
      marginTop: 6,
      background: gang.aktiv ? '#fff' : '#F9FAFB',
      opacity: gang.aktiv ? 1 : 0.65,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {isOrg && (
          <button
            onClick={() => onChange({ ...gang, aktiv: !gang.aktiv })}
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 15, padding: 0, flexShrink: 0 }}
          >
            {gang.aktiv ? '☑' : '☐'}
          </button>
        )}

        <span style={{ fontSize: 13, fontWeight: 600, color: '#374151', minWidth: 76, flexShrink: 0 }}>{label}</span>

        {isOrg ? (
          <select
            value={gang.chef ?? ''}
            onChange={e => onChange({ ...gang, chef: (e.target.value as Chef) || undefined, rezept: undefined })}
            style={{ fontSize: 12, border: '1px solid #D1D5DB', borderRadius: 7, padding: '3px 6px', background: '#fff', color: gang.chef ? (CFG[gang.chef]?.c ?? '#111') : '#9CA3AF', maxWidth: 110 }}
          >
            <option value="">— Koch —</option>
            {members.map(m => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
        ) : chefName ? (
          <span style={{ fontSize: 12, color: CFG[gang.chef!]?.c ?? '#374151', fontWeight: 600 }}>{chefName}</span>
        ) : (
          <span style={{ fontSize: 12, color: '#9CA3AF' }}>Kein Koch</span>
        )}

        {gang.gericht && (
          <span style={{ fontSize: 12, color: '#374151', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {gang.emoji} {gang.gericht}
            {hasRecipe && <span style={{ color: '#1D9E75', marginLeft: 4 }}>✓</span>}
          </span>
        )}
      </div>

      {gang.aktiv && !gang.chef && (
        <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 5 }}>
          {isOrg ? 'Koch eintragen, dann Gericht wählen' : 'Erst Koch eintragen'}
        </div>
      )}

      {gang.aktiv && gang.chef && canEdit && (
        <div style={{ marginTop: 8 }}>
          {!showIdea && !showAnpassen && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                onClick={() => setShowIdea(true)}
                style={{ padding: '5px 10px', fontSize: 12, border: '1px solid #D1D5DB', borderRadius: 8, background: '#F9FAFB', cursor: 'pointer' }}
              >
                💡 Meine Idee
              </button>
              <button
                onClick={onOpenRezeptbuch}
                style={{ padding: '5px 10px', fontSize: 12, border: '1px solid #D1D5DB', borderRadius: 8, background: '#F9FAFB', cursor: 'pointer' }}
              >
                📖 Aus Rezepten
              </button>
              {gang.gericht && (
                <button
                  onClick={() => setShowAnpassen(true)}
                  disabled={anpassenLoading}
                  style={{ padding: '5px 10px', fontSize: 12, border: '1px solid #D1D5DB', borderRadius: 8, background: '#F9FAFB', cursor: anpassenLoading ? 'default' : 'pointer', opacity: anpassenLoading ? 0.6 : 1 }}
                >
                  {anpassenLoading ? '⏳' : '✏️ Anpassen'}
                </button>
              )}
            </div>
          )}

          {showIdea && (
            <div style={{ display: 'flex', gap: 5 }}>
              <input
                type="text"
                autoFocus
                value={ideaInput}
                placeholder={`${label} eingeben…`}
                onChange={e => setIdeaInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleIdeaSubmit(); if (e.key === 'Escape') setShowIdea(false) }}
                style={{ flex: 1, fontSize: 13, border: '1px solid #1D9E75', borderRadius: 8, padding: '5px 8px' }}
              />
              <button onClick={handleIdeaSubmit} style={{ padding: '5px 10px', fontSize: 12, background: '#1D9E75', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}>OK</button>
              <button onClick={() => { setShowIdea(false); setIdeaInput('') }} style={{ padding: '5px 8px', fontSize: 12, background: '#F3F4F6', border: 'none', borderRadius: 8, cursor: 'pointer' }}>✕</button>
            </div>
          )}

          {showAnpassen && (
            <div style={{ display: 'flex', gap: 5 }}>
              <input
                type="text"
                autoFocus
                value={anpassenInput}
                placeholder="Was soll angepasst werden?"
                onChange={e => setAnpassenInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleAnpassenSubmit(); if (e.key === 'Escape') setShowAnpassen(false) }}
                style={{ flex: 1, fontSize: 13, border: '1px solid #6366F1', borderRadius: 8, padding: '5px 8px' }}
              />
              <button onClick={handleAnpassenSubmit} style={{ padding: '5px 10px', fontSize: 12, background: '#6366F1', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}>OK</button>
              <button onClick={() => { setShowAnpassen(false); setAnpassenInput('') }} style={{ padding: '5px 8px', fontSize: 12, background: '#F3F4F6', border: 'none', borderRadius: 8, cursor: 'pointer' }}>✕</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
