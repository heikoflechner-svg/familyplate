'use client'
import { useState } from 'react'
import type { BesondererTag, Chef, FamilyMember } from '../lib/state'
import { canEditBesonderenTag } from '../lib/wochenUtils'
import { buildDefaultMahlzeiten, saveSpecialDay, deleteSpecialDay } from '../lib/specialDaysLogic'

const VORSCHLAEGE: { emoji: string; name: string }[] = [
  { emoji: '🎄', name: 'Weihnachten' },
  { emoji: '🐣', name: 'Ostern' },
  { emoji: '🎂', name: 'Geburtstag' },
  { emoji: '🎆', name: 'Silvester' },
  { emoji: '🎉', name: 'Feier' },
]

interface Props {
  tags: BesondererTag[]
  currentUser: Chef
  canEditSettings: boolean
  members: FamilyMember[]
  onSelect: (tag: BesondererTag) => void
  onTagsChange: (tags: BesondererTag[]) => void
  onBack: () => void
}

export default function BesondererTagListe({ tags, currentUser, canEditSettings, members, onSelect, onTagsChange, onBack }: Props) {
  const [creating, setCreating] = useState(false)
  const [newEmoji, setNewEmoji] = useState('🎉')
  const [newName, setNewName] = useState('')
  const [newDatum, setNewDatum] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const [createLoading, setCreateLoading] = useState(false)

  const isOrg = canEditBesonderenTag(canEditSettings)

  function selectVorschlag(v: { emoji: string; name: string }) {
    setNewEmoji(v.emoji)
    setNewName(v.name)
  }

  async function handleCreate() {
    if (!newName.trim() || !newDatum) { setCreateError('Name und Datum sind Pflichtfelder.'); return }
    setCreateError(null)
    setCreateLoading(true)
    try {
      const memberIds = members.map(m => m.id as Chef)
      const newTag: BesondererTag = {
        id: crypto.randomUUID(),
        datum: newDatum,
        name: newName.trim(),
        emoji: newEmoji,
        mahlzeiten: buildDefaultMahlzeiten(memberIds),
        festgemacht: false,
        createdBy: currentUser,
        createdAt: new Date().toISOString(),
      }
      await saveSpecialDay(newTag)
      const sorted = [...tags, newTag].sort((a, b) => a.datum.localeCompare(b.datum))
      onTagsChange(sorted)
      setCreating(false)
      setNewName('')
      setNewDatum('')
      setNewEmoji('🎉')
      onSelect(newTag)
    } finally {
      setCreateLoading(false)
    }
  }

  return (
    <div className="screen active" style={{ overflowY: 'auto' }}>
      <div className="topbar">
        <button className="back" onClick={onBack}>‹</button>
        <h1>Besondere Tage</h1>
      </div>
      <div className="content" style={{ padding: '0 16px 32px' }}>

        {tags.length === 0 && !creating && (
          <div style={{ textAlign: 'center', color: '#9CA3AF', fontSize: 13, marginTop: 32 }}>
            Noch keine besonderen Tage angelegt.
          </div>
        )}

        {tags.map(tag => {
          const date = new Date(tag.datum + 'T12:00:00')
          const dateStr = date.toLocaleDateString('de-DE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
          const activeMeals = tag.mahlzeiten.filter(m => m.aktiv).length
          return (
            <button
              key={tag.id}
              onClick={() => onSelect(tag)}
              style={{
                display: 'flex', alignItems: 'center', gap: 14, width: '100%',
                background: '#fff', border: '1px solid #E5E7EB', borderRadius: 14,
                padding: '14px 16px', marginTop: 10, cursor: 'pointer', textAlign: 'left',
              }}
            >
              <span style={{ fontSize: 28, flexShrink: 0 }}>{tag.emoji}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: '#111' }}>{tag.name}</div>
                <div style={{ fontSize: 12, color: '#6B7280', marginTop: 2 }}>
                  {dateStr} · {activeMeals} Mahlzeit{activeMeals !== 1 ? 'en' : ''}
                  {tag.festgemacht && <span style={{ color: '#1D9E75', marginLeft: 6 }}>✅ festgemacht</span>}
                </div>
              </div>
              <span style={{ color: '#bbb', fontSize: 18 }}>›</span>
            </button>
          )
        })}

        {/* Anlegen-Formular */}
        {isOrg && creating && (
          <div style={{ background: '#F9FAFB', border: '1px solid #E5E7EB', borderRadius: 14, padding: '16px', marginTop: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#374151', marginBottom: 10 }}>Neuer besonderer Tag</div>

            <div style={{ fontSize: 12, color: '#6B7280', marginBottom: 6 }}>Anlass wählen:</div>
            <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', marginBottom: 12 }}>
              {VORSCHLAEGE.map(v => (
                <button
                  key={v.name}
                  onClick={() => selectVorschlag(v)}
                  style={{
                    padding: '5px 10px', fontSize: 13, borderRadius: 20,
                    border: `1px solid ${newEmoji === v.emoji && newName === v.name ? '#1D9E75' : '#D1D5DB'}`,
                    background: newEmoji === v.emoji && newName === v.name ? '#D1FAE5' : '#fff',
                    cursor: 'pointer',
                  }}
                >
                  {v.emoji} {v.name}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
              <input
                type="text"
                value={newEmoji}
                onChange={e => setNewEmoji(e.target.value || '🎉')}
                style={{ width: 44, fontSize: 20, border: '1px solid #D1D5DB', borderRadius: 8, padding: '6px 6px', textAlign: 'center' }}
              />
              <input
                type="text"
                value={newName}
                placeholder="Name (z.B. Heiligabend)"
                onChange={e => setNewName(e.target.value)}
                style={{ flex: 1, fontSize: 13, border: '1px solid #D1D5DB', borderRadius: 8, padding: '6px 10px' }}
              />
            </div>

            <input
              type="date"
              value={newDatum}
              onChange={e => setNewDatum(e.target.value)}
              style={{ width: '100%', fontSize: 13, border: '1px solid #D1D5DB', borderRadius: 8, padding: '6px 10px', marginBottom: 10, boxSizing: 'border-box' }}
            />

            {createError && <div style={{ fontSize: 12, color: '#DC2626', marginBottom: 8 }}>{createError}</div>}

            <div style={{ display: 'flex', gap: 8 }}>
              <button
                onClick={handleCreate}
                disabled={createLoading}
                style={{ flex: 1, padding: '10px 0', fontSize: 13, fontWeight: 600, background: '#1D9E75', color: '#fff', border: 'none', borderRadius: 10, cursor: createLoading ? 'default' : 'pointer', opacity: createLoading ? 0.7 : 1 }}
              >
                {createLoading ? '…' : 'Anlegen'}
              </button>
              <button
                onClick={() => { setCreating(false); setCreateError(null) }}
                style={{ padding: '10px 16px', fontSize: 13, background: '#F3F4F6', border: 'none', borderRadius: 10, cursor: 'pointer' }}
              >
                Abbrechen
              </button>
            </div>
          </div>
        )}

        {isOrg && !creating && (
          <button
            onClick={() => setCreating(true)}
            style={{
              width: '100%', marginTop: 14, padding: '12px 0', fontSize: 14, fontWeight: 600,
              background: '#F0FDF4', color: '#1D9E75', border: '1px dashed #A7F3D0', borderRadius: 14, cursor: 'pointer',
            }}
          >
            + Besonderer Tag
          </button>
        )}
      </div>
    </div>
  )
}
