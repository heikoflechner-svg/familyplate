'use client'
import { useState } from 'react'
import type { BesondererGast } from '../lib/state'
import { ALLERGIE_OPTIONS } from '../lib/allergenOptions'

interface Props {
  gast: BesondererGast
  index: number
  onChange: (updated: BesondererGast) => void
  onDelete: () => void
}

export default function BesondererTagGast({ gast, index, onChange, onDelete }: Props) {
  const [expanded, setExpanded] = useState(false)

  function toggleAllergen(value: string) {
    const has = gast.allergien.includes(value)
    onChange({ ...gast, allergien: has ? gast.allergien.filter(a => a !== value) : [...gast.allergien, value] })
  }

  const selectedLabels = gast.allergien
    .map(v => ALLERGIE_OPTIONS.find(o => o.value === v)?.label ?? v)
    .join(', ')

  return (
    <div style={{ background: '#F9FAFB', border: '1px solid #E5E7EB', borderRadius: 10, padding: '10px 12px', marginTop: 8 }}>
      {/* Name + Löschen */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 13, color: '#6B7280', flexShrink: 0 }}>Gast {index + 1}</span>
        <input
          type="text"
          value={gast.name ?? ''}
          placeholder="Name (optional)"
          onChange={e => onChange({ ...gast, name: e.target.value || undefined })}
          style={{ flex: 1, fontSize: 13, border: '1px solid #D1D5DB', borderRadius: 7, padding: '5px 8px', background: '#fff' }}
        />
        <button
          onClick={onDelete}
          style={{ padding: '4px 8px', background: '#FEE2E2', border: 'none', borderRadius: 7, fontSize: 13, color: '#DC2626', cursor: 'pointer', flexShrink: 0 }}
        >
          ✕
        </button>
      </div>

      {/* Unverträglichkeiten – eingeklappt / ausgeklappt */}
      {!expanded ? (
        // Eingeklappt: ausgewählte Labels + ✏️-Button
        <button
          onClick={() => setExpanded(true)}
          style={{
            background: 'none', border: '1px solid #E5E7EB', borderRadius: 8,
            padding: '4px 10px', fontSize: 12, cursor: 'pointer', textAlign: 'left',
            color: gast.allergien.length > 0 ? '#374151' : '#9CA3AF',
            display: 'block', width: '100%',
          }}
        >
          {gast.allergien.length > 0 ? selectedLabels : 'Keine Unverträglichkeiten'} ✏️
        </button>
      ) : (
        // Ausgeklappt: alle Optionen + Fertig
        <div>
          <div style={{ fontSize: 11, color: '#6B7280', marginBottom: 5 }}>Unverträglichkeiten auswählen:</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 8 }}>
            {ALLERGIE_OPTIONS.map(opt => {
              const active = gast.allergien.includes(opt.value)
              return (
                <button
                  key={opt.value}
                  onClick={() => toggleAllergen(opt.value)}
                  style={{
                    padding: '3px 8px', fontSize: 11,
                    border: `1px solid ${active ? '#1D9E75' : '#D1D5DB'}`,
                    borderRadius: 20,
                    background: active ? '#D1FAE5' : '#fff',
                    color: active ? '#065F46' : '#374151',
                    cursor: 'pointer',
                  }}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
          <button
            onClick={() => setExpanded(false)}
            style={{ padding: '4px 14px', fontSize: 12, background: '#1D9E75', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}
          >
            Fertig
          </button>
        </div>
      )}
    </div>
  )
}
