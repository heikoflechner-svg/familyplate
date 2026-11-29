'use client'
import { useState } from 'react'
import type { BesondererGang, Chef, FamilyMember } from '../lib/state'
import { GANG_LABEL } from '../lib/specialDaysLogic'
import { canEditGang, canEditBesonderenTag } from '../lib/wochenUtils'
import { buildMemberCfg, DEFAULT_MEMBERS } from '../lib/familyLogic'
import RecipeModal from './RecipeModal'

interface Props {
  gang: BesondererGang
  currentUser: Chef
  canEditSettings: boolean
  members: FamilyMember[]
  onChange: (updated: BesondererGang) => void
  onOpenRezeptbuch: () => void
  onAnpassen: (wunsch: string) => void
  anpassenLoading?: boolean
  rezeptLoading?: boolean
  rezeptFailed?: boolean
  onRetryFestmachen?: () => void
}

export default function BesondererTagGang({
  gang, currentUser, canEditSettings, members, onChange, onOpenRezeptbuch, onAnpassen, anpassenLoading,
  rezeptLoading, rezeptFailed, onRetryFestmachen,
}: Props) {
  const [showIdea, setShowIdea] = useState(false)
  const [ideaInput, setIdeaInput] = useState('')
  const [showAnpassen, setShowAnpassen] = useState(false)
  const [anpassenInput, setAnpassenInput] = useState('')
  const [showModal, setShowModal] = useState(false)

  const CFG = buildMemberCfg(members.length ? members : DEFAULT_MEMBERS)
  const isOrg = canEditBesonderenTag(canEditSettings)
  // canEditGang ist die einzige Quelle für Gericht-Edit-Rechte (Bug 2)
  const canEdit = canEditGang(currentUser, gang.chef, canEditSettings)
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

  function StatusLabel() {
    if (!gang.gericht) return null
    if (hasRecipe) return (
      <button
        onClick={() => setShowModal(true)}
        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 11, color: '#1D9E75', display: 'block', marginTop: 4, textAlign: 'left' }}
      >
        📄 Rezept fertig – antippen
      </button>
    )
    if (rezeptLoading) return (
      <span style={{ fontSize: 11, color: '#6366F1', display: 'block', marginTop: 4 }}>⏳ wird erstellt …</span>
    )
    if (rezeptFailed) return (
      <button
        onClick={onRetryFestmachen}
        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 11, color: '#DC2626', display: 'block', marginTop: 4 }}
      >
        ⚠️ Fehler – Nochmal versuchen
      </button>
    )
    return (
      <span style={{ fontSize: 11, color: '#9CA3AF', display: 'block', marginTop: 4 }}>Rezept entsteht beim Festmachen</span>
    )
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

      {/* Zeile 1: Aktiv-Toggle + Typ-Label + Koch */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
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
      </div>

      {/* Zeile 2: Gericht (eigene Zeile, umbrechend) + Status */}
      {gang.aktiv && gang.gericht && (
        <div style={{ marginTop: 6 }}>
          {hasRecipe ? (
            <button
              onClick={() => setShowModal(true)}
              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left', fontSize: 13, color: '#111', fontWeight: 500, lineHeight: 1.4, whiteSpace: 'normal', display: 'block', width: '100%' }}
            >
              {gang.emoji} {gang.gericht}
            </button>
          ) : (
            <span style={{ fontSize: 13, color: '#374151', lineHeight: 1.4, display: 'block' }}>
              {gang.emoji} {gang.gericht}
            </span>
          )}
          <StatusLabel />
        </div>
      )}

      {/* Allergen-Hinweis: Personen ohne KI-Anpassung */}
      {gang.aktiv && gang.allergenHinweis && gang.allergenHinweis.length > 0 && (
        <div style={{ marginTop: 6 }}>
          {canEdit ? (
            <button
              onClick={() => setShowAnpassen(true)}
              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 11, color: '#D97706', textAlign: 'left', display: 'block' }}
            >
              ⚠️ Nicht angepasst für {gang.allergenHinweis.join(', ')} – ✏️ Anpassen
            </button>
          ) : (
            <span style={{ fontSize: 11, color: '#D97706', display: 'block' }}>
              ⚠️ Nicht angepasst für {gang.allergenHinweis.join(', ')}
            </span>
          )}
        </div>
      )}

      {/* Hinweis: kein Koch gesetzt */}
      {gang.aktiv && !gang.chef && (
        <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 5 }}>
          {isOrg ? 'Koch eintragen, dann Gericht wählen' : 'Erst Koch eintragen'}
        </div>
      )}

      {/* Hinweis: Koch gesetzt, aber kein Edit-Recht */}
      {gang.aktiv && gang.chef && !canEdit && (
        <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 5 }}>
          Kocht {chefName} – nur sie/er oder Organisator/Eltern können das ändern
        </div>
      )}

      {/* Aktions-Buttons: nur wenn canEdit */}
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
              {hasRecipe && (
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

      {/* Rezept-Modal (Bug 3b) */}
      {showModal && gang.rezept && (
        <RecipeModal
          name={`${gang.emoji ?? ''} ${gang.gericht ?? ''}`.trim()}
          rezept={gang.rezept}
          onClose={() => setShowModal(false)}
          onAdjust={canEdit ? () => { setShowModal(false); setShowAnpassen(true) } : undefined}
        />
      )}
    </div>
  )
}
