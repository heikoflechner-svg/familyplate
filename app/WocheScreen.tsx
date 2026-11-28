'use client'
import { useState, useEffect, useRef, useMemo } from 'react'
import { generateWeekPlan, getRemySuggestions, generateRecipe, getRecipeForDish, rescaleRecipeLocally, findInRezeptbuch, normalizeForMatch, adjustRecipe, loadMissingRecipes, getPersonCountForSlot, saveLastDishes, isFullRecipe, getLastRecipeErrorCode, getMondayIso, getNextMondayIso, applySwap, checkAllergiesForSwap, checkFreshnessWarning, loadHistoryDishes, fetchFreshMealsData, saveMealsDataOnly, mergeRecipeToDb } from '../lib/mealLogic'
import { checkAllergens, formatAllergenWarningsCard } from '../lib/allergenCheck'
import { rescaleShoppingListMengen, rewriteShoppingItemsForDish, swapShoppingItemsTags, generateShoppingList, removeShoppingItemsForDish, moveShoppingItemsForDish, generateItemsForEntry, computeNextWeekCoverage } from '../lib/shoppingLogic'
import { getFreezerListString, getPantryListString, addFreezerItem, deleteFreezerItem, addPantryItem } from '../lib/freezerLogic'
import { buildFamilyPrompt, buildMemberCfg, DEFAULT_MEMBERS, buildErnährungsHinweis } from '../lib/familyLogic'
import type { WeekPlanEntry, Rezept, FreezerItem, PantryItem, Wish, Chef, WochenSlot, FamilyMember, DayAttendance, ChangeProposal, ShoppingItem, RemyVorschlag, NextWeekData, NextWeekWish, PlanSettings, TagMahlzeitenKonfig, RezeptbuchEntry, ErnährungsVorgabe } from '../lib/state'
import { computeRatingAvg, fmtAvg, type DishRating } from '../lib/dishRatingsLogic'
import { supabase } from '../lib/supabase'
import SlotWunschPanel from './SlotWunschPanel'
import RecipeModal from './RecipeModal'
import RezeptbuchScreen, { type RezeptSelection } from './RezeptbuchScreen'
import { getMeal, mealsKey, migrateMealsDataAddSlotKeys } from '../lib/mealsDataUtils'
import { getAllergenBaseName } from '../lib/allergenUtils'
import { getWochenchefUtil, canEditWeekUtil } from '../lib/wochenUtils'

const WOCHENTAGE = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag']
const TAG_SHORT: Record<string, string> = {
  Montag: 'Mo', Dienstag: 'Di', Mittwoch: 'Mi', Donnerstag: 'Do',
  Freitag: 'Fr', Samstag: 'Sa', Sonntag: 'So',
}

function countFullSlots(md: Record<string, Rezept>): number {
  return Object.keys(md).filter(k =>
    /^(Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)-/.test(k) && isFullRecipe(md[k])
  ).length
}


function getKW(isoDate: string): number {
  const d = new Date(isoDate + 'T00:00:00')
  const thu = new Date(d)
  thu.setDate(d.getDate() + 3 - (d.getDay() + 6) % 7)
  // ISO-Kalenderwoche: gezählt ab dem 1. Januar (nicht dem 4.). Tagesdifferenz
  // runden, damit DST-Übergänge keine ±1h-Bruchteile in die Wochenzahl tragen.
  const yearStart = new Date(thu.getFullYear(), 0, 1)
  const days = Math.round((thu.getTime() - yearStart.getTime()) / 86400000)
  return Math.ceil((days + 1) / 7)
}
function getWeekRange(mondayIso: string): string {
  const mon = new Date(mondayIso + 'T00:00:00')
  const sun = new Date(mon)
  sun.setDate(mon.getDate() + 6)
  const M = ['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez']
  return `${mon.getDate()}.–${sun.getDate()}. ${M[sun.getMonth()]}`
}
// Konkretes Datum eines Wochentags innerhalb der Woche (Montag = Index 0), z.B. "14. Sep"
function getTagDate(mondayIso: string, tag: string): string {
  const idx = WOCHENTAGE.indexOf(tag)
  if (idx < 0) return ''
  const d = new Date(mondayIso + 'T00:00:00')
  d.setDate(d.getDate() + idx)
  const M = ['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez']
  return `${d.getDate()}. ${M[d.getMonth()]}`
}


// Extrahiert eindeutige Personennamen aus ersetzteZutaten-Einträgen wie "1 Packung ... (für Heiko)"
function extractPersonNames(arr: string[]): string {
  const names: string[] = []
  const seen = new Set<string>()
  for (const entry of arr) {
    const m = entry.match(/\(für ([^)]+)\)/)
    if (m?.[1] && !seen.has(m[1])) { seen.add(m[1]); names.push(m[1]) }
  }
  return names.length > 0 ? names.join(', ') : 'Familie'
}

// Kompaktformat: "für Heiko: glutenfreier Pizzateig, laktosefreier Käse · für Tim: vegane Bratwurst"
function formatErsetzteZutatenKurz(arr: string[]): string {
  const byPerson: Record<string, string[]> = {}
  const noPerson: string[] = []
  for (const entry of arr) {
    const personMatch = entry.match(/\(für ([^)]+)\)\s*$/)
    const person = personMatch?.[1] ?? null
    let ingredient = entry.replace(/\s*\(für [^)]+\)\s*$/, '').trim()
    // Führende Mengenangabe entfernen (z.B. "1 Packung ", "200g ", "2 EL ")
    ingredient = ingredient.replace(/^\d+[\d,.]*\s*(g|ml|kg|l|cl|EL|TL|Stk\.?|Packung|Pck\.?|Dose|Glas|Scheiben?|Stück|Prisen?|x)?\s+/i, '').trim()
    if (person) {
      byPerson[person] = byPerson[person] ?? []
      byPerson[person].push(ingredient)
    } else {
      noPerson.push(ingredient)
    }
  }
  const parts = Object.entries(byPerson).map(([p, items]) => `für ${p}: ${items.join(', ')}`)
  if (noPerson.length > 0) parts.push(noPerson.join(', '))
  return parts.join(' · ')
}

function todayGerman(): string {
  return WOCHENTAGE[(new Date().getDay() + 6) % 7]
}

function getEaster(year: number): Date {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const mo = Math.floor((h + l - 7 * m + 114) / 31) - 1
  const dy = ((h + l - 7 * m + 114) % 31) + 1
  return new Date(year, mo, dy)
}

function isShoppingClosed(isoDate: string): 'sunday' | 'holiday' | null {
  const d = new Date(isoDate + 'T00:00:00')
  if (d.getDay() === 0) return 'sunday'
  const y = d.getFullYear(), mo = d.getMonth() + 1, dy = d.getDate()
  const fixed: [number, number][] = [[1,1],[1,6],[5,1],[8,15],[10,3],[11,1],[12,25],[12,26]]
  if (fixed.some(([m, dd]) => m === mo && dd === dy)) return 'holiday'
  const easter = getEaster(y)
  const offset = (n: number) => { const r = new Date(easter); r.setDate(r.getDate() + n); return r }
  if ([-2, 1, 39, 50, 60].map(offset).some(r => r.getFullYear() === y && r.getMonth() + 1 === mo && r.getDate() === dy)) return 'holiday'
  return null
}

function getSlot(weekPlan: WeekPlanEntry[], tag: string, slot: 'Mittag' | 'Abend'): WeekPlanEntry | null {
  return weekPlan.find(e => e.tag === tag && e.slot === slot) ?? null
}

// ── Shared "Gericht ändern" button panel ──────────────────────────────────────
type SubMode = 'manual' | 'pantry' | 'ergaenzung' | 'eigen'
type GAPCfg = {
  subMode: SubMode | null
  setSubMode: (m: SubMode | null) => void
  textInput: string
  setTextInput: (v: string) => void
  manualTyp: 'leicht' | 'normal' | null
  setManualTyp: (t: 'leicht' | 'normal' | null) => void
  stockItems: Array<{ id: string; name: string; emoji: string; menge: string }>
  remyBusy: boolean
  anyBusy: boolean
  currentTyp?: 'leicht' | 'normal'
  onRemy: () => void
  onTypToggle: () => void
  onApplyManual: (name: string, typ?: 'leicht' | 'normal') => void
  onApplyStock: (name: string, emoji: string) => void
  onApplyErgaenzung: (text: string) => void
  flash?: boolean
  onOpenRezeptbuch?: () => void
  // Move & Remove (optional – only shown when provided)
  onMoveClick?: () => void
  onRemoveClick?: () => void
  removeConfirmNode?: React.ReactNode
  bookConfirm?: { bookEntry: RezeptbuchEntry; onConfirmWithBook: () => void; onConfirmWithRemy: () => void } | null
  rezeptbuchEntries?: RezeptbuchEntry[]
  eigenMembers?: { id: string; name: string; allergien?: string[] }[]
  eigenNorm?: Record<string, string>
  eigenSelectedPerson?: string | null
  setEigenSelectedPerson?: (p: string | null) => void
  onApplyEigen?: (personId: string, text: string) => void
  onClearEigen?: (personId: string) => void
}
function gerichtAendernPanel(c: GAPCfg) {
  function toggle(mode: SubMode) {
    c.setSubMode(c.subMode === mode ? null : mode)
    c.setTextInput('')
    if (mode !== 'manual') c.setManualTyp(null)
    c.setEigenSelectedPerson?.(null)
  }
  const dis = c.anyBusy
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        <button onClick={() => { if (!dis && !c.remyBusy) c.onRemy() }} disabled={dis}
          style={{ flex: 1, padding: '6px 4px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: (dis || c.remyBusy) ? 'default' : 'pointer', fontSize: 11, color: c.remyBusy ? '#085041' : '#555', minWidth: 60, opacity: dis ? 0.4 : 1 }}>
          {c.remyBusy ? '⏳…' : (<><div>🐀 Rémy schlägt vor</div><div style={{ fontSize: 11, color: '#8899aa' }}>neues Gericht</div></>)}
        </button>
        <button onClick={() => toggle('manual')}
          style={{ flex: 1, padding: '6px 4px', border: `1px solid ${c.subMode === 'manual' ? '#1D9E75' : '#ddd'}`, borderRadius: 8, background: c.subMode === 'manual' ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: c.subMode === 'manual' ? '#0F6E56' : '#555', minWidth: 60 }}>
          <div>💡 Meine Idee</div>
          <div style={{ fontSize: 11, color: c.subMode === 'manual' ? '#0F6E56' : '#8899aa' }}>Rémy plant</div>
        </button>
        <button onClick={() => toggle('pantry')}
          style={{ flex: 1, padding: '6px 4px', border: `1px solid ${c.subMode === 'pantry' ? '#1D9E75' : '#ddd'}`, borderRadius: 8, background: c.subMode === 'pantry' ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: c.subMode === 'pantry' ? '#0F6E56' : '#555', minWidth: 60 }}>
          ❄️ Aus Vorrat
        </button>
        <button onClick={() => toggle('ergaenzung')}
          style={{ flex: 1, padding: '6px 4px', border: `1px solid ${c.subMode === 'ergaenzung' ? '#1D9E75' : '#ddd'}`, borderRadius: 8, background: c.subMode === 'ergaenzung' ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: c.subMode === 'ergaenzung' ? '#0F6E56' : '#555', minWidth: 60 }}>
          <div>✏️ Anpassen</div>
          <div style={{ fontSize: 11, color: c.subMode === 'ergaenzung' ? '#0F6E56' : '#8899aa' }}>z.B. ohne Oliven</div>
        </button>
        <button onClick={() => { if (!dis) c.onOpenRezeptbuch?.() }}
          style={{ flex: 1, padding: '6px 4px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: dis ? 'default' : 'pointer', fontSize: 11, color: '#555', minWidth: 60, opacity: dis ? 0.4 : 1 }}>
          📖 Aus Rezepten
        </button>
        {c.eigenMembers && c.eigenMembers.length > 0 && (
          <button onClick={() => toggle('eigen')}
            style={{ flex: 1, padding: '6px 4px', border: `1px solid ${c.subMode === 'eigen' ? '#D97706' : '#ddd'}`, borderRadius: 8, background: c.subMode === 'eigen' ? '#FEF3C7' : 'white', cursor: 'pointer', fontSize: 11, color: c.subMode === 'eigen' ? '#92400E' : '#555', minWidth: 60 }}>
            <div>🙋 Eigenes</div>
            <div style={{ fontSize: 11, color: c.subMode === 'eigen' ? '#92400E' : '#8899aa' }}>Essen</div>
          </button>
        )}
        <button onClick={() => { if (!dis) c.onTypToggle() }} disabled={dis}
          style={{ flex: 1, padding: '6px 4px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: dis ? 'default' : 'pointer', fontSize: 11, color: '#555', minWidth: 60, opacity: dis ? 0.4 : 1 }}>
          {c.currentTyp === 'leicht' ? '🍲 lieber Hauptmahlzeit' : '🥗 lieber leicht'}
        </button>
      </div>
      {c.subMode === 'manual' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <input type="text" value={c.textInput} onChange={ev => c.setTextInput(ev.target.value)}
              onKeyDown={ev => ev.key === 'Enter' && !!c.textInput.trim() && c.onApplyManual(c.textInput, c.manualTyp ?? undefined)}
              placeholder="z.B. Lasagne mit Rinderhack…" autoFocus
              style={{ flex: 1, fontSize: 12, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 6, outline: 'none' }} />
            <button onClick={() => c.onApplyManual(c.textInput, c.manualTyp ?? undefined)} disabled={!c.textInput.trim()}
              style={{ padding: '6px 12px', border: 'none', borderRadius: 6, background: '#1D9E75', color: 'white', fontSize: 12, fontWeight: 600, cursor: c.textInput.trim() ? 'pointer' : 'default', opacity: c.textInput.trim() ? 1 : 0.4 }}>✓</button>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button onClick={() => c.setManualTyp(c.manualTyp === 'leicht' ? null : 'leicht')}
              style={{ flex: 1, padding: '4px', border: `1px solid ${c.manualTyp === 'leicht' ? '#4338CA' : '#ddd'}`, borderRadius: 6, background: c.manualTyp === 'leicht' ? '#EEF2FF' : 'white', cursor: 'pointer', fontSize: 11, color: c.manualTyp === 'leicht' ? '#4338CA' : '#888' }}>
              🥗 leicht
            </button>
            <button onClick={() => c.setManualTyp(c.manualTyp === 'normal' ? null : 'normal')}
              style={{ flex: 1, padding: '4px', border: `1px solid ${c.manualTyp === 'normal' ? '#0F6E56' : '#ddd'}`, borderRadius: 6, background: c.manualTyp === 'normal' ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: c.manualTyp === 'normal' ? '#0F6E56' : '#888' }}>
              🍲 normal
            </button>
          </div>
          {c.rezeptbuchEntries && c.textInput.length >= 2 && !c.bookConfirm && (() => {
            const normIn = normalizeForMatch(c.textInput)
            const suggs = normIn.length < 2 ? [] : c.rezeptbuchEntries.filter(e => {
              const n = normalizeForMatch(e.rezept.name)
              return n.length >= 2 && (n.includes(normIn) || normIn.includes(n))
            }).slice(0, 5)
            return suggs.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 2 }}>
                {suggs.map(e => (
                  <button key={e.rezept.name}
                    onClick={() => { c.setTextInput(e.rezept.name); c.onApplyManual(e.rezept.name, c.manualTyp ?? undefined) }}
                    style={{ padding: '3px 8px', border: '1px solid #B2DFCC', borderRadius: 12, background: '#E1F5EE', fontSize: 11, color: '#0F6E56', cursor: 'pointer' }}>
                    📖 {e.rezept.name}
                  </button>
                ))}
              </div>
            ) : null
          })()}
          {c.bookConfirm && (
            <div style={{ marginTop: 6, background: '#F0FAF5', border: '1px solid #B2DFCC', borderRadius: 10, padding: '12px 14px' }}>
              <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4, color: '#111' }}>📖 Rezept aus dem Buch verwenden?</div>
              <div style={{ fontSize: 12, color: '#444', marginBottom: 10 }}>„{c.bookConfirm.bookEntry.rezept.name}" ist bereits im Rezeptbuch gespeichert.</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button onClick={c.bookConfirm.onConfirmWithRemy}
                  style={{ flex: 1, padding: '9px 8px', border: '1px solid #ddd', borderRadius: 8, background: 'white', fontSize: 12, cursor: 'pointer', color: '#555' }}>
                  Nein, Rémy neu
                </button>
                <button onClick={c.bookConfirm.onConfirmWithBook}
                  style={{ flex: 1, padding: '9px 8px', border: 'none', borderRadius: 8, background: '#1D9E75', fontSize: 12, fontWeight: 700, cursor: 'pointer', color: 'white' }}>
                  Ja, aus dem Buch 📖
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {c.subMode === 'ergaenzung' && (
        <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
          <input type="text" value={c.textInput} onChange={ev => c.setTextInput(ev.target.value)}
            onKeyDown={ev => ev.key === 'Enter' && !!c.textInput.trim() && c.onApplyErgaenzung(c.textInput)}
            placeholder="z.B. Erbsen dazu, kein Käse…" autoFocus
            style={{ flex: 1, fontSize: 12, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 6, outline: 'none' }} />
          <button onClick={() => c.onApplyErgaenzung(c.textInput)} disabled={!c.textInput.trim()}
            style={{ padding: '6px 12px', border: 'none', borderRadius: 6, background: '#1D9E75', color: 'white', fontSize: 12, fontWeight: 600, cursor: c.textInput.trim() ? 'pointer' : 'default', opacity: c.textInput.trim() ? 1 : 0.4 }}>✓</button>
        </div>
      )}
      {c.subMode === 'eigen' && c.eigenMembers && c.eigenMembers.length > 0 && (
        <div style={{ marginTop: 4 }}>
          {c.eigenNorm && Object.keys(c.eigenNorm).length > 0 && (
            <div style={{ marginBottom: 6 }}>
              {Object.entries(c.eigenNorm).map(([pid, t]) => {
                const m = c.eigenMembers!.find(m => m.id === pid)
                return (
                  <div key={pid} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                    <span style={{ flex: 1, fontSize: 11, color: '#444' }}>🙋 {m?.name ?? pid}{t ? `: ${t}` : ''}</span>
                    <button onClick={() => c.onClearEigen?.(pid)}
                      style={{ flexShrink: 0, padding: '2px 6px', border: '1px solid #FECACA', borderRadius: 6, background: '#FEF2F2', color: '#DC2626', fontSize: 11, cursor: 'pointer', lineHeight: 1.2 }}>✕</button>
                  </div>
                )
              })}
            </div>
          )}
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 4 }}>
            {c.eigenMembers.map(m => {
              const hasOwn = !!(c.eigenNorm ?? {})[m.id]
              const isSelected = c.eigenSelectedPerson === m.id
              return (
                <button key={m.id}
                  onClick={() => { c.setEigenSelectedPerson?.(isSelected ? null : m.id); c.setTextInput('') }}
                  style={{ padding: '5px 9px', border: `1px solid ${isSelected ? '#D97706' : hasOwn ? '#1D9E75' : '#e5e7eb'}`, borderRadius: 8, background: isSelected ? '#FEF3C7' : hasOwn ? '#E1F5EE' : 'white', color: isSelected ? '#92400E' : hasOwn ? '#0F6E56' : '#444', fontSize: 11, cursor: 'pointer', fontWeight: isSelected ? 700 : 400 }}>
                  {m.name || m.id}
                </button>
              )
            })}
          </div>
          {c.eigenSelectedPerson && (
            <div>
              <div style={{ display: 'flex', gap: 6, marginBottom: 4 }}>
                <input
                  value={c.textInput}
                  onChange={ev => c.setTextInput(ev.target.value)}
                  placeholder="Was isst du? (optional)"
                  autoFocus
                  style={{ flex: 1, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 8, fontSize: 11 }}
                />
                <button
                  onClick={() => c.onApplyEigen?.(c.eigenSelectedPerson!, c.textInput.trim())}
                  style={{ padding: '6px 12px', border: '1px solid #D97706', borderRadius: 8, background: '#FFFBEB', color: '#92400E', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>🙋 OK</button>
              </div>
              {(() => {
                const selM = c.eigenMembers?.find(m => m.id === c.eigenSelectedPerson)
                const allergien = selM?.allergien ?? []
                return allergien.length > 0 ? (
                  <div style={{ fontSize: 10, color: '#D97706', marginTop: 2 }}>⚠️ {selM?.name}: {allergien.join(', ')}</div>
                ) : null
              })()}
            </div>
          )}
        </div>
      )}
      {c.subMode === 'pantry' && (
        c.stockItems.length === 0
          ? <div style={{ fontSize: 11, color: '#bbb', textAlign: 'center', padding: '4px 0', marginTop: 4 }}>Nichts im Vorrat</div>
          : <div style={{ maxHeight: 120, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>
              {c.stockItems.map(item => (
                <button key={item.id} onClick={() => c.onApplyStock(item.name, item.emoji)}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', border: '1px solid #eee', borderRadius: 6, background: 'white', cursor: 'pointer', textAlign: 'left' }}>
                  <span style={{ fontSize: 14 }}>{item.emoji}</span>
                  <span style={{ flex: 1, fontSize: 12, color: '#333' }}>{item.name}</span>
                  <span style={{ fontSize: 10, color: '#bbb' }}>{item.menge}</span>
                </button>
              ))}
            </div>
      )}
      {!c.subMode && c.flash && (
        <div style={{ fontSize: 11, color: '#0F6E56', padding: '3px 2px', fontWeight: 600 }}>
          ✓ Gespeichert – Rezept wird angepasst
        </div>
      )}
      {(c.onMoveClick || c.onRemoveClick) && (
        <div style={{ borderTop: '1px solid #f0f0f0', marginTop: 4, paddingTop: 4, display: 'flex', gap: 4 }}>
          {c.onMoveClick && (
            <button onClick={c.onMoveClick}
              style={{ flex: 1, padding: '5px 4px', border: '1px solid #ddd', borderRadius: 7, background: 'white', cursor: 'pointer', fontSize: 11, color: '#555' }}>
              → Verschieben</button>
          )}
          {c.onRemoveClick && (
            <button onClick={c.onRemoveClick}
              style={{ flex: 1, padding: '5px 4px', border: '1px solid #ddd', borderRadius: 7, background: 'white', cursor: 'pointer', fontSize: 11, color: '#555' }}>
              🗑 Entfernen</button>
          )}
        </div>
      )}
      {c.removeConfirmNode}
    </div>
  )
}

interface Props {
  weekPlan: WeekPlanEntry[]
  mealsData: Record<string, Rezept>
  mittagsloseTage: string[]
  planWE: boolean
  freezerItems: FreezerItem[]
  pantryItems: PantryItem[]
  wishes: Wish[]
  currentUser: Chef
  wochenchef: Chef
  members: FamilyMember[]
  attendance: DayAttendance[]
  attendanceConfirmed: Chef[]
  proposals: ChangeProposal[]
  planConfirmed: boolean
  shopDone: boolean
  onWeekPlanChange: (plan: WeekPlanEntry[], meals: Record<string, Rezept>) => Promise<void>
  onWeekPlanAndWishesChange: (plan: WeekPlanEntry[], meals: Record<string, Rezept>, wishes: Wish[]) => Promise<void>
  onWishesChange: (wishes: Wish[]) => Promise<void>
  onAttendanceChange: (a: DayAttendance[]) => Promise<void>
  onAttendanceConfirmedChange: (confirmed: Chef[]) => Promise<void>
  onPlanConfirm?: (entries: WeekPlanEntry[]) => Promise<void>
  onProposalsChange: (proposals: ChangeProposal[]) => Promise<void>
  onWochenchefChange: (chef: Chef) => Promise<void>
  onPlanConfirmedChange: (confirmed: boolean) => Promise<void>
  onShopDoneChange: (done: boolean) => Promise<void>
  shoppingList: ShoppingItem[]
  onShoppingListChange: (list: ShoppingItem[]) => Promise<void>
  onFreezerChange: (items: FreezerItem[]) => void
  onPantryChange?: (items: PantryItem[]) => void
  initialView?: 'home' | 'attendance'
  onInitialViewConsumed?: () => void
  shoppingDays?: string[]
  shoppingPersons?: Record<string, Chef>
  onShoppingPersonsChange?: (persons: Record<string, Chef>) => Promise<void>
  lastDishes?: string[]
  weekStart?: string | null
  nextWeekStart?: string | null
  nextWeekData?: NextWeekData | null
  onNextWeekDataChange?: (data: Partial<NextWeekData>, nextMonday: string) => Promise<void>
  onActivateNextWeek?: () => Promise<void>
  onAttendanceBack?: () => void
  canEditSettings?: boolean
  memberStatuses?: { kuerzel: string; role: string; isLinked: boolean }[]
  planSettings?: PlanSettings | null
  onPlanSettingsChange?: (settings: PlanSettings, weekType: 'current' | 'next') => Promise<void>
  defaultMealConfig?: Record<string, TagMahlzeitenKonfig>
  defaultPlanWE?: boolean
  onGoToMehr?: () => void
  rezeptbuchEntries?: RezeptbuchEntry[]
  onSaveToBook?: (rezept: Rezept) => Promise<void>
  onMarkGekocht?: (id: string) => void
  dishRatings?: DishRating[]
  onRateGericht?: (gerName: string, sterne: number, member?: Chef, rezept?: Rezept) => void
  ernährungsVorgabe?: ErnährungsVorgabe
  onNwRecipeGenUpdate?: (progress: { done: number; total: number } | null) => void
}

type View = 'home' | 'week' | 'plan' | 'attendance'
type PlanState = 'options' | 'loading' | 'results'

// Frist-Logik: 1 Tag vor dem nächsten Einkaufstag, 20:00 Uhr.
// Gibt null zurück wenn kein Einkaufstag konfiguriert.
function getShoppingDeadlineStatus(shoppingDays: string[], now = new Date()):
  { passed: boolean; deadlineDayName: string; shoppingDayName: string; deadlineDate: string } | null {
  const nameToNum: Record<string, number> = {
    Sonntag: 0, Montag: 1, Dienstag: 2, Mittwoch: 3, Donnerstag: 4, Freitag: 5, Samstag: 6,
  }
  const numToName = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag']
  const M = ['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez']
  if (shoppingDays.length === 0) return null
  const todayNum = now.getDay()
  let earliestFuture: { deadline: Date; deadlineDayNum: number; shoppingDayName: string } | null = null
  let mostRecentPast: { deadline: Date; deadlineDayNum: number; shoppingDayName: string } | null = null
  for (const shoppingName of shoppingDays) {
    const shoppingNum = nameToNum[shoppingName]
    if (shoppingNum === undefined) continue
    if (shoppingNum < todayNum) continue  // diese Woche bereits vorbei
    const deadlineNum = (shoppingNum - 1 + 7) % 7
    if (shoppingNum === todayNum) {
      // Einkaufstag = heute → Frist war gestern 20:00 = vorbei
      const d = new Date(now); d.setDate(d.getDate() - 1); d.setHours(20, 0, 0, 0)
      if (!mostRecentPast || d > mostRecentPast.deadline)
        mostRecentPast = { deadline: d, deadlineDayNum: deadlineNum, shoppingDayName: shoppingName }
      continue
    }
    const daysUntil = deadlineNum - todayNum
    const deadline = new Date(now)
    deadline.setDate(deadline.getDate() + daysUntil)
    deadline.setHours(20, 0, 0, 0)
    if (now < deadline) {
      if (!earliestFuture || deadline < earliestFuture.deadline)
        earliestFuture = { deadline, deadlineDayNum: deadlineNum, shoppingDayName: shoppingName }
    } else {
      if (!mostRecentPast || deadline > mostRecentPast.deadline)
        mostRecentPast = { deadline, deadlineDayNum: deadlineNum, shoppingDayName: shoppingName }
    }
  }
  if (earliestFuture) return { passed: false, deadlineDayName: numToName[earliestFuture.deadlineDayNum], shoppingDayName: earliestFuture.shoppingDayName, deadlineDate: `${earliestFuture.deadline.getDate()}. ${M[earliestFuture.deadline.getMonth()]}` }
  if (mostRecentPast) return { passed: true, deadlineDayName: numToName[mostRecentPast.deadlineDayNum], shoppingDayName: mostRecentPast.shoppingDayName, deadlineDate: `${mostRecentPast.deadline.getDate()}. ${M[mostRecentPast.deadline.getMonth()]}` }
  return null
}

export default function WocheScreen({
  weekPlan, mealsData, mittagsloseTage, planWE, freezerItems, pantryItems,
  wishes, currentUser, wochenchef, members, attendance, attendanceConfirmed, proposals, planConfirmed, shopDone, onWeekPlanChange, onWeekPlanAndWishesChange, onWishesChange,
  onAttendanceChange, onAttendanceConfirmedChange, onPlanConfirm, onProposalsChange, onWochenchefChange, onPlanConfirmedChange, onShopDoneChange,
  shoppingList, onShoppingListChange, onFreezerChange, onPantryChange,
  initialView = 'home',
  onInitialViewConsumed,
  shoppingDays = [],
  shoppingPersons = {},
  onShoppingPersonsChange,
  lastDishes = [],
  weekStart = null,
  nextWeekStart = null,
  nextWeekData = null,
  onNextWeekDataChange,
  onActivateNextWeek,
  onAttendanceBack,
  canEditSettings = false,
  memberStatuses = [],
  planSettings = null,
  onPlanSettingsChange,
  defaultMealConfig,
  defaultPlanWE = false,
  onGoToMehr,
  rezeptbuchEntries = [],
  onSaveToBook,
  onMarkGekocht,
  dishRatings = [],
  onRateGericht,
  ernährungsVorgabe,
  onNwRecipeGenUpdate,
}: Props) {
  const cwStart = weekStart ?? getMondayIso()
  const nwStart = nextWeekStart ?? getNextMondayIso()
  function getWochenchef(woche: 'cw' | 'nw'): Chef {
    return getWochenchefUtil(woche, wochenchef, nextWeekData?.wochenchef)
  }
  function canEditWeek(person: Chef, woche: 'cw' | 'nw'): boolean {
    return canEditWeekUtil(person, woche, wochenchef, nextWeekData?.wochenchef, canEditSettings)
  }
  function getOrgOrAdmin(): Chef {
    const org = members.find(m => {
      const st = memberStatuses.find(s => s.kuerzel === m.id)
      return st?.role === 'owner' || st?.role === 'admin'
    })
    return (org?.id ?? wochenchef) as Chef
  }

  const hasMittag = (tag: string) => !mittagsloseTage.includes(tag)
  const personNames: Record<Chef, string> = Object.fromEntries(
    (members.length ? members : DEFAULT_MEMBERS).map(m => [m.id, m.name])
  ) as Record<Chef, string>
  const familyPrompt = buildFamilyPrompt(members.length ? members : DEFAULT_MEMBERS)
  const ernährungsHinweis = ernährungsVorgabe
    ? buildErnährungsHinweis(ernährungsVorgabe, new Date().getMonth() + 1)
    : undefined

  const FLEISCH_KEYWORDS = ['huhn', 'hähnchen', 'hühnchen', 'rind', 'steak', 'schnitzel', 'hack', 'wurst', 'speck', 'bacon', 'schwein', 'pork', 'lamm', 'turkey', 'truthahn', 'ente', 'pute', 'gulasch', 'bolognese', 'fleisch', 'salami', 'schinken', 'bratwurst', 'kassler', 'chicken', 'geschnetzeltes']
  const FISCH_KEYWORDS = ['lachs', 'thunfisch', 'kabeljau', 'forelle', 'fisch', 'garnelen', 'shrimps', 'calamari', 'zander', 'makrele', 'hering', 'tilapia', 'scholle', 'meeresfrüchte', 'muscheln', 'seelachs', 'pangasius', 'dorade', 'wolfsbarsch']
  function classifyGericht(name: string): 'fleisch' | 'fisch' | null {
    const n = name.toLowerCase()
    if (FISCH_KEYWORDS.some(k => n.includes(k))) return 'fisch'
    if (FLEISCH_KEYWORDS.some(k => n.includes(k))) return 'fleisch'
    return null
  }
  function getErnährungsWarnung(entry: WeekPlanEntry, planContext?: WeekPlanEntry[]): string | null {
    if (!ernährungsVorgabe) return null
    const typ = classifyGericht(entry.gericht)
    if (!typ) return null
    if (ernährungsVorgabe.grundhaltung === 'vegan') {
      if (typ === 'fleisch') return '⚠️ Fleisch'
      if (typ === 'fisch') return '⚠️ Fisch'
    }
    if (ernährungsVorgabe.grundhaltung === 'vegetarisch' && typ === 'fleisch') return '⚠️ Fleisch'
    if (typ === 'fleisch' && ernährungsVorgabe.vegetarischeTage?.includes(entry.tag)) return '⚠️ Fleisch'
    if (typ === 'fleisch' && ernährungsVorgabe.fleischMaxProWoche != null && planContext) {
      const count = planContext.filter(e => classifyGericht(e.gericht) === 'fleisch').length
      if (count > ernährungsVorgabe.fleischMaxProWoche) return '⚠️ zu viel Fleisch'
    }
    return null
  }
  const gaesteProTag = attendance.filter(a => (a.gaeste ?? 0) > 0).map(a => ({ tag: a.tag, gaeste: a.gaeste }))
  const activeMembers = members.length ? members : DEFAULT_MEMBERS
  const CFG = buildMemberCfg(activeMembers)

  const allergenCheckMembers = useMemo(
    () => activeMembers.filter(m => m.allergien.length > 0).map(m => ({ name: m.name, allergien: m.allergien })),
    [activeMembers],
  )

  function getRecipeAllergenWarnings(rezept: Rezept | undefined): string[] {
    if (!isFullRecipe(rezept) || allergenCheckMembers.length === 0) return []
    return formatAllergenWarningsCard(checkAllergens(rezept!, allergenCheckMembers))
  }

  function getRecipeAllergenWarningsForEntry(rezept: Rezept | undefined, e: WeekPlanEntry): string[] {
    if (!isFullRecipe(rezept) || allergenCheckMembers.length === 0) return []
    const excludedIds = new Set([...Object.keys(normalizeEigenesEssen(e.eigenesEssen)), ...Object.keys(e.resteEsser ?? {})])
    if (excludedIds.size === 0) return formatAllergenWarningsCard(checkAllergens(rezept!, allergenCheckMembers))
    const excludedNames = new Set(activeMembers.filter(m => excludedIds.has(m.id)).map(m => m.name))
    const filtered = allergenCheckMembers.filter(m => !excludedNames.has(m.name))
    if (filtered.length === 0) return []
    return formatAllergenWarningsCard(checkAllergens(rezept!, filtered))
  }

  function normalizeEigenesEssen(raw: WeekPlanEntry['eigenesEssen']): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      result[k] = typeof v === 'string' ? v : ''
    }
    return result
  }

  function getErsetzteFromZutaten(
    zutaten: import('../lib/state').Rezeptzutat[] | undefined,
    eigenNorm: Record<string, string>,
  ): string[] {
    if (!zutaten) return []
    const eigenPersonNames = new Set(Object.keys(eigenNorm).map(id => personNames[id] ?? id))
    return zutaten
      .filter(z => z.fuer && !eigenPersonNames.has(z.fuer))
      .map(z => `${z.menge} ${z.name} (für ${z.fuer})`.trim())
  }
  const memberIds = activeMembers.map(m => m.id)
  const suggestedNextChef: Chef = ([...activeMembers].sort((a, b) => {
    const aCount = a.wochenchefStat?.count ?? 0
    const bCount = b.wochenchefStat?.count ?? 0
    if (aCount !== bCount) return aCount - bCount
    const aDate = a.wochenchefStat?.lastWeek ?? ''
    const bDate = b.wochenchefStat?.lastWeek ?? ''
    return aDate < bDate ? -1 : aDate > bDate ? 1 : 0
  }).find(m => m.id !== wochenchef)?.id ?? activeMembers.find(m => m.id !== wochenchef)?.id ?? activeMembers[0]?.id ?? '') as Chef
  const wishDeadlineStatus = getShoppingDeadlineStatus(shoppingDays)
  const wishDeadlinePassed = planConfirmed && (wishDeadlineStatus?.passed ?? false)
  const wishDeadlineHint = wishDeadlinePassed && wishDeadlineStatus
    ? `Änderungen waren nur bis ${wishDeadlineStatus.deadlineDayName} 20:00 Uhr möglich – Einkauf ist am ${wishDeadlineStatus.shoppingDayName}`
    : undefined
  const wishHintChefPart = personNames[wochenchef]
    ? `an ${personNames[wochenchef]} (Wochenchef)`
    : 'an den Wochenchef'
  const wishHint: string | undefined = planConfirmed
    ? weekStart
      ? `Der Plan für KW ${getKW(weekStart)} ist bestätigt. Dein Wunsch geht als Änderungsvorschlag ${wishHintChefPart}.`
      : `Der Plan ist bestätigt. Dein Wunsch geht als Änderungsvorschlag ${wishHintChefPart}.`
    : (wishDeadlineStatus && !wishDeadlineStatus.passed
        ? `Wünsche bis ${wishDeadlineStatus.deadlineDayName}, ${wishDeadlineStatus.deadlineDate} eintragen – danach plant der Wochenchef.`
        : undefined)
  const wochenchefHasNoAccount = memberStatuses.length > 0 && memberStatuses.find(s => s.kuerzel === wochenchef)?.isLinked !== true

  const nwPlanSettings = (nextWeekData as NextWeekData | null)?.planSettings ?? null
  // Hinweis: NW-Plan noch nicht freigegeben, aber Einkaufsfrist nähert sich
  const nwPlanChef = nextWeekData?.wochenchef ?? wochenchef
  const canSeeDraft = canEditWeek(currentUser, 'nw')
  const nwAlertDeadline = (
    shoppingDays.length > 0 &&
    canEditWeek(currentUser, 'nw') &&
    !(nextWeekData?.planConfirmed ?? false)
  ) ? getShoppingDeadlineStatus(shoppingDays) : null

  const [view, setView] = useState<View>(initialView)
  const [restoreView, setRestoreView] = useState<'home' | 'week' | 'plan'>('home')
  useEffect(() => {
    if (initialView === 'attendance') {
      setRestoreView(view === 'home' || view === 'week' || view === 'plan' ? view : 'home')
      setView('attendance')
      onInitialViewConsumed?.()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialView])
  const [planState, setPlanState] = useState<PlanState>('options')
  const [pendingPlan, setPendingPlan] = useState<WeekPlanEntry[]>([])
  const [pendingPlanMeals, setPendingPlanMeals] = useState<Record<string, Rezept>>({})
  const [pendingDayMeals, setPendingDayMeals] = useState<Record<string, Rezept>>({})
  const [planProgress, setPlanProgress] = useState(0)
  const [planStep, setPlanStep] = useState('')
  const planTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const planStartRef = useRef(0)
  const [showWeekHint, setShowWeekHint] = useState(false)
  const [expandedAllergenKeys, setExpandedAllergenKeys] = useState<Set<string>>(() => new Set())
  const planViewRef = useRef<HTMLDivElement>(null)

  // localStorage: Vorschlag bei Reload wiederherstellen
  useEffect(() => {
    try {
      const savedPlan = localStorage.getItem('fp_pendingPlan')
      const savedMeals = localStorage.getItem('fp_pendingPlanMeals')
      if (savedPlan && savedMeals) {
        const plan = JSON.parse(savedPlan) as WeekPlanEntry[]
        if (plan.length > 0) {
          setPendingPlan(plan)
          setPendingPlanMeals(JSON.parse(savedMeals) as Record<string, Rezept>)
          setPlanState('results')
          setView('plan')
        }
      }
    } catch {
      localStorage.removeItem('fp_pendingPlan')
      localStorage.removeItem('fp_pendingPlanMeals')
    }
  }, [])

  useEffect(() => {
    if (pendingPlan.length > 0) {
      localStorage.setItem('fp_pendingPlan', JSON.stringify(pendingPlan))
      localStorage.setItem('fp_pendingPlanMeals', JSON.stringify(pendingPlanMeals))
    } else {
      localStorage.removeItem('fp_pendingPlan')
      localStorage.removeItem('fp_pendingPlanMeals')
    }
  }, [pendingPlan, pendingPlanMeals])
  useEffect(() => {
    const days = planWE ? WOCHENTAGE : WOCHENTAGE.slice(0, 5)
    if (planState === 'loading') {
      setPlanProgress(0)
      planStartRef.current = Date.now()
      const steps = [
        { at: 0,     pct: 0,  label: 'Analysiere Familienprofil…' },
        { at: 1200,  pct: 8,  label: `Plane ${days[0]}…` },
        { at: 3500,  pct: 22, label: `Plane ${days[1]}…` },
        { at: 6000,  pct: 36, label: `Plane ${days[2]}…` },
        { at: 8500,  pct: 50, label: `Plane ${days[3]}…` },
        { at: 11000, pct: 63, label: `Plane ${days[4]}…` },
        ...(planWE ? [
          { at: 12800, pct: 72, label: `Plane ${days[5]}…` },
          { at: 14200, pct: 79, label: `Plane ${days[6]}…` },
        ] : []),
        { at: planWE ? 15500 : 13000, pct: 86, label: 'Erstelle Rezepte…' },
        { at: planWE ? 17000 : 16000, pct: 92, label: 'Prüfe Unverträglichkeiten…' },
        { at: planWE ? 19000 : 18500, pct: 95, label: 'Fast fertig…' },
      ]
      setPlanStep(steps[0].label)
      planTimerRef.current = setInterval(() => {
        const elapsed = Date.now() - planStartRef.current
        let current = steps[0]
        let next: (typeof steps)[0] | null = null
        for (let i = 0; i < steps.length; i++) {
          if (elapsed >= steps[i].at) { current = steps[i]; next = steps[i + 1] ?? null }
        }
        let pct = current.pct
        if (next) {
          const frac = Math.min((elapsed - current.at) / (next.at - current.at), 1)
          pct = current.pct + (next.pct - current.pct) * frac
        }
        setPlanProgress(Math.min(pct, 95))
        setPlanStep(current.label)
      }, 100)
    } else if (planState === 'results') {
      if (planTimerRef.current) { clearInterval(planTimerRef.current); planTimerRef.current = null }
      setPlanProgress(100)
    } else {
      if (planTimerRef.current) { clearInterval(planTimerRef.current); planTimerRef.current = null }
      setPlanProgress(0)
      setPlanStep('')
    }
    return () => {
      if (planTimerRef.current) { clearInterval(planTimerRef.current); planTimerRef.current = null }
    }
  }, [planState, planWE])

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [selectedMealName, setSelectedMealName] = useState<string | null>(null)
  const [recipeContext, setRecipeContext] = useState<{ tag: string; slot: WochenSlot; source: 'current' | 'pending' | 'nwPending' | 'nwSaved'; emoji: string } | null>(null)
  const [recipeLoading, setRecipeLoading] = useState<string | null>(null)
  const [recipeErrorReason, setRecipeErrorReason] = useState<string | null>(null)
  const [adjustAllergieHinweise, setAdjustAllergieHinweise] = useState<string[]>([])
  const [saveToBookLoading, setSaveToBookLoading] = useState(false)
  const [savedToBookName, setSavedToBookName] = useState<string | null>(null)
  const [afterAdjustMealName, setAfterAdjustMealName] = useState<string | null>(null)
  const [recipeSourceNote, setRecipeSourceNote] = useState<string | null>(null)
  const [pendingBookConfirm, setPendingBookConfirm] = useState<{
    bookEntry: RezeptbuchEntry
    onConfirmWithBook: () => void
    onConfirmWithRemy: () => void
  } | null>(null)

  const [chefAltSelection, setChefAltSelection] = useState<Record<string, string>>({})
  const [chefErgaenzungIds, setChefErgaenzungIds] = useState<string[]>([])
  const [nachtragsIds, setNachtragsIds] = useState<string[]>([])
  const [nachtragsAltIds, setNachtragsAltIds] = useState<string[]>([])

  const [kochPanelKey, setKochPanelKey] = useState<string | null>(null)
  const [restPortionen, setRestPortionen] = useState<Record<string, number>>({})
  const [vorratHinweis, setVorratHinweis] = useState(false)
  const [showPastDays, setShowPastDays] = useState(false)

  const [swapSource, setSwapSource] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [swapTarget, setSwapTarget] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [swapSaving, setSwapSaving] = useState(false)
  const [swapChef1, setSwapChef1] = useState<Chef | null>(null)
  const [swapChef2, setSwapChef2] = useState<Chef | null>(null)

  const [removeConfirmKey, setRemoveConfirmKey] = useState<string | null>(null)
  const [restzutatenDialog, setRestzutatenDialog] = useState<{
    tag: string; slot: WochenSlot; entry: WeekPlanEntry
    items: Array<{ item: ShoppingItem; checked: boolean; zuGefriertruhe: boolean; isMeatOrFish: boolean }>
  } | null>(null)
  const [shopWarningKey, setShopWarningKey] = useState<string | null>(null)
  const skipNextShopWarnRef = useRef(false)
  const [moveSource, setMoveSource] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [movePendingTarget, setMovePendingTarget] = useState<{ tag: string; slot: WochenSlot; isNextWeek: boolean } | null>(null)
  const [moveSaving, setMoveSaving] = useState(false)

  const [nwSwapSource, setNwSwapSource] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [nwSwapTarget, setNwSwapTarget] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [nwSwapSaving, setNwSwapSaving] = useState(false)
  const [nwSwapChef1, setNwSwapChef1] = useState<Chef | null>(null)
  const [nwSwapChef2, setNwSwapChef2] = useState<Chef | null>(null)

  const [nwRemoveConfirmKey, setNwRemoveConfirmKey] = useState<string | null>(null)
  const [nwMoveSource, setNwMoveSource] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [nwMovePendingTarget, setNwMovePendingTarget] = useState<{ tag: string; slot: WochenSlot } | null>(null)

  const [ratingEditKey, setRatingEditKey] = useState<string | null>(null)

  const [wishFormKey, setWishFormKey] = useState<string | null>(null)
  const [nextWeekWishInput, setNextWeekWishInput] = useState('')
  const [nextWeekWishSaving, setNextWeekWishSaving] = useState(false)

  // ── Nächste Woche – Wochenchef auto-assign ───────────────────────────────
  const [nwChefPickerOpen, setNwChefPickerOpen] = useState(false)
  const nwAutoAssignAttempted = useRef(false)
  useEffect(() => {
    if (!planConfirmed || !onNextWeekDataChange) return
    if (nextWeekData?.wochenchef) { nwAutoAssignAttempted.current = false; return }
    if (nwAutoAssignAttempted.current) return
    if (memberStatuses.length === 0) return
    const eligible = activeMembers.filter(m => {
      const st = memberStatuses.find(s => s.kuerzel === m.id)
      return st?.isLinked === true && st.role !== 'parent' && m.id !== wochenchef
    })
    let autoChef: Chef | null = null
    if (eligible.length > 0) {
      const sorted = [...eligible].sort((a, b) => {
        const ac = a.wochenchefStat?.count ?? 0, bc = b.wochenchefStat?.count ?? 0
        if (ac !== bc) return ac - bc
        const ad = a.wochenchefStat?.lastWeek ?? '', bd = b.wochenchefStat?.lastWeek ?? ''
        return ad < bd ? -1 : ad > bd ? 1 : 0
      })
      autoChef = (sorted[0]?.id ?? null) as Chef | null
    } else {
      const owner = activeMembers.find(m => {
        const st = memberStatuses.find(s => s.kuerzel === m.id)
        return st?.role === 'owner' && st?.isLinked === true && m.id !== wochenchef
      })
      autoChef = owner ? owner.id as Chef : null
    }
    if (!autoChef) return
    nwAutoAssignAttempted.current = true
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    void onNextWeekDataChange({ wochenchef: autoChef, wochenchefAutoAssigned: true }, nextMonday)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planConfirmed, nextWeekData?.wochenchef])

  // ── Hintergrund-Migration: ältere Haiku-Rezepte (ohne rezeptVersion) neu erstellen ─
  const migrationRunRef = useRef(false)
  const weekPlanRef = useRef(weekPlan)
  useEffect(() => { weekPlanRef.current = weekPlan }, [weekPlan])
  const mealsDataRef = useRef(mealsData)
  useEffect(() => { mealsDataRef.current = mealsData }, [mealsData])
  useEffect(() => {
    if (migrationRunRef.current) return
    if (weekPlan.length === 0) return
    migrationRunRef.current = true

    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const mondayDate = new Date((weekStart ?? getMondayIso()) + 'T00:00:00')
    const mbs = members.length ? members : DEFAULT_MEMBERS

    const tasks: { entry: WeekPlanEntry; isNextWeek: boolean }[] = []

    for (const entry of weekPlan) {
      const dayIdx = WOCHENTAGE.indexOf(entry.tag)
      if (dayIdx === -1) continue
      const entryDate = new Date(mondayDate)
      entryDate.setDate(mondayDate.getDate() + dayIdx)
      if (entryDate < today) continue
      const r = getMeal(mealsData, entry.tag, entry.slot, entry.gericht)
      if (!r || !isFullRecipe(r)) continue
      if ((r.rezeptVersion ?? 0) >= 2) continue
      tasks.push({ entry, isNextWeek: false })
    }

    if (onNextWeekDataChange && nextWeekData?.plan && nextWeekData.mealsData) {
      for (const entry of nextWeekData.plan) {
        const r = getMeal(nextWeekData.mealsData, entry.tag, entry.slot, entry.gericht)
        if (!r || !isFullRecipe(r)) continue
        if ((r.rezeptVersion ?? 0) >= 2) continue
        tasks.push({ entry, isNextWeek: true })
      }
    }

    if (tasks.length === 0) return

    async function runMigration() {
      let accMeals = { ...mealsDataRef.current }
      let accShoppingList = [...shoppingList]
      let accNwMeals = { ...(nextWeekData?.mealsData ?? {}) }
      let accNwShoppingList = [...(nextWeekData?.shoppingList ?? [])]

      for (const { entry, isNextWeek } of tasks) {
        try {
          const att = isNextWeek ? (nextWeekData?.attendance ?? []) : attendance
          const personCount = getPersonCountForSlot(entry.tag, entry.slot, att, mbs)

          if (!isNextWeek) {
            const slotK = mealsKey(entry.tag, entry.slot)
            // Kostenschutz: Slot-Key ist schon v2 → überspringen
            if ((accMeals[slotK]?.rezeptVersion ?? 0) >= 2 && accMeals[slotK]?.fuerGericht === entry.gericht) continue
            // Kostenschutz: Name-Key hat v2 → in Slot-Key kopieren, kein KI-Aufruf
            const existingName = accMeals[entry.gericht]
            if ((existingName?.rezeptVersion ?? 0) >= 2) {
              accMeals = { ...accMeals, [slotK]: { ...existingName, fuerGericht: entry.gericht } }
              console.info('[saveMeals]', 'WocheScreen-runMigration', countFullSlots(accMeals), new Date().toISOString())
              await onWeekPlanChange(weekPlanRef.current, accMeals)
              if (planConfirmed) {
                accShoppingList = rewriteShoppingItemsForDish(accShoppingList, entry, accMeals[slotK], false)
                await onShoppingListChange(accShoppingList)
              }
              continue
            }
          }

          const rezept = await getRecipeForDish(
            entry.gericht, entry.emoji,
            getFreezerListString(freezerItems), getPantryListString(pantryItems),
            familyPrompt, personCount, allergenCheckMembers,
            entry.mahlzeitTyp as 'leicht' | 'normal' | undefined,
            rezeptbuchEntries,
          )
          if (!rezept) continue
          const merged: Rezept = {
            ...rezept,
            personenAnzahl: personCount,
            ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : [],
            rezeptVersion: 2,
          }
          if (!isNextWeek) {
            const slotK = mealsKey(entry.tag, entry.slot)
            accMeals = { ...accMeals, [entry.gericht]: merged, [slotK]: { ...merged, fuerGericht: entry.gericht } }
            console.info('[saveMeals]', 'WocheScreen-runMigration', countFullSlots(accMeals), new Date().toISOString())
            await onWeekPlanChange(weekPlanRef.current, accMeals)
            if (planConfirmed) {
              accShoppingList = rewriteShoppingItemsForDish(accShoppingList, entry, merged, false)
              await onShoppingListChange(accShoppingList)
            }
          } else if (onNextWeekDataChange) {
            const nextMonday = nextWeekStart ?? getNextMondayIso()
            const slotK = mealsKey(entry.tag, entry.slot)
            accNwMeals = { ...accNwMeals, [entry.gericht]: merged, [slotK]: { ...merged, fuerGericht: entry.gericht } }
            accNwShoppingList = rewriteShoppingItemsForDish(accNwShoppingList, entry, merged, false)
            await onNextWeekDataChange({ mealsData: accNwMeals, shoppingList: accNwShoppingList }, nextMonday)
            if (shoppingList.some(i => i.gericht === entry.gericht && !!i.nextWeek && !i.erledigt)) {
              accShoppingList = rewriteShoppingItemsForDish(accShoppingList, entry, merged, true)
              await onShoppingListChange(accShoppingList)
            }
          }
        } catch {
          // Skip failed recipe silently
        }
      }
    }

    void runMigration()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekPlan.length])

  // ── Nächste Woche – Plan-State ────────────────────────────────────────────
  const [nwExpanded, setNwExpanded] = useState(false)
  const [nwAttendanceOpen, setNwAttendanceOpen] = useState(false)
  const [nwPlanLoading, setNwPlanLoading] = useState(false)
  const [nwPendingPlan, setNwPendingPlan] = useState<WeekPlanEntry[] | null>(null)
  const [nwPendingMeals, setNwPendingMeals] = useState<Record<string, Rezept>>({})
  const [nwSlotLoading, setNwSlotLoading] = useState<string | null>(null)
  const [nwEditMealKey, setNwEditMealKey] = useState<string | null>(null)
  const [nwGerichtEditKey, setNwGerichtEditKey] = useState<string | null>(null)
  const [nwMealSubMode, setNwMealSubMode] = useState<SubMode | null>(null)
  const [nwMealErgSaved, setNwMealErgSaved] = useState(false)
  const [nwMealEigenPerson, setNwMealEigenPerson] = useState<string | null>(null)
  const [nwManualDish, setNwManualDish] = useState('')
  const [nwSaving, setNwSaving] = useState(false)
  const [nwPlanProgress, setNwPlanProgress] = useState(0)
  const [nwPlanError, setNwPlanError] = useState(false)
  const [nwPlanErrorCode, setNwPlanErrorCode] = useState<string | null>(null)
  const nwPlanStartRef = useRef(0)
  const nwPlanTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const nwDraftRestoredRef = useRef(false)
  const nwDraftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // NW-Entwurf aus Supabase wiederherstellen (nur für Berechtigte)
  useEffect(() => {
    if (nextWeekData?.isDraft === true && nextWeekData.plan?.length && canSeeDraft && !nwDraftRestoredRef.current) {
      nwDraftRestoredRef.current = true
      setNwPendingPlan(nextWeekData.plan)
      setNwPendingMeals(nextWeekData.mealsData ?? {})
      setNwExpanded(true)
    }
  }, [nextWeekData?.isDraft, canSeeDraft]) // eslint-disable-line react-hooks/exhaustive-deps

  // NW-Entwurf debounced in Supabase speichern
  useEffect(() => {
    if (!nwPendingPlan || !onNextWeekDataChange || nextWeekData?.planConfirmed) return
    if (nwDraftSaveTimerRef.current) clearTimeout(nwDraftSaveTimerRef.current)
    const plan = nwPendingPlan
    const meals = nwPendingMeals
    const mon = nextWeekStart ?? getNextMondayIso()
    const saveChange = onNextWeekDataChange
    nwDraftSaveTimerRef.current = setTimeout(() => {
      void saveChange({ plan, mealsData: meals, isDraft: true }, mon)
    }, 2000)
    return () => { if (nwDraftSaveTimerRef.current) clearTimeout(nwDraftSaveTimerRef.current) }
  }, [nwPendingPlan, nwPendingMeals]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (nwPlanLoading) {
      setNwPlanProgress(0)
      setNwPlanError(false)
      setNwPlanErrorCode(null)
      nwPlanStartRef.current = Date.now()
      const steps = [
        { at: 0,     pct: 0  },
        { at: 2000,  pct: 15 },
        { at: 6000,  pct: 35 },
        { at: 12000, pct: 55 },
        { at: 18000, pct: 72 },
        { at: 24000, pct: 85 },
        { at: 30000, pct: 92 },
        { at: 40000, pct: 95 },
      ]
      nwPlanTimerRef.current = setInterval(() => {
        const elapsed = Date.now() - nwPlanStartRef.current
        let current = steps[0]
        let next: (typeof steps)[0] | null = null
        for (let i = 0; i < steps.length; i++) {
          if (elapsed >= steps[i].at) { current = steps[i]; next = steps[i + 1] ?? null }
        }
        let pct = current.pct
        if (next) {
          const frac = Math.min((elapsed - current.at) / (next.at - current.at), 1)
          pct = current.pct + (next.pct - current.pct) * frac
        }
        setNwPlanProgress(Math.min(pct, 95))
      }, 150)
    } else {
      if (nwPlanTimerRef.current) { clearInterval(nwPlanTimerRef.current); nwPlanTimerRef.current = null }
    }
    return () => {
      if (nwPlanTimerRef.current) { clearInterval(nwPlanTimerRef.current); nwPlanTimerRef.current = null }
    }
  }, [nwPlanLoading])

  async function submitNextWeekWish() {
    if (!nextWeekWishInput.trim() || !onNextWeekDataChange) return
    setNextWeekWishSaving(true)
    const wish: NextWeekWish = { id: crypto.randomUUID(), person: currentUser, text: nextWeekWishInput.trim() }
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const currentWishes = nextWeekData?.wishes ?? []
    await onNextWeekDataChange({ wishes: [...currentWishes, wish] }, nextMonday)
    setNextWeekWishInput('')
    setNextWeekWishSaving(false)
  }

  async function generateNwPlan() {
    if (!onNextWeekDataChange) return
    setNwPlanLoading(true)
    setNwPendingPlan(null)
    const nwPw = defaultPlanWE
    const nwMtl = nwPlanSettings?.mittagsloseTage ?? mittagsloseTage
    try {
      const historyDishes = await loadHistoryDishes(4)
      const mergedLastDishes = [...new Set([...historyDishes, ...lastDishes])].slice(0, 40)
      const nwVermeidenList = rezeptbuchEntries.filter(e => e.vermeiden).map(e => e.rezept.name)
      const nwRezeptbuchNamen = rezeptbuchEntries
        .filter(e => !e.vermeiden)
        .filter(e => !mergedLastDishes.some(d => d.toLowerCase() === e.rezept.name.toLowerCase()))
        .sort((a, b) => {
          const avgA = a.anzahlStimmen > 0 ? a.sterneSumme / a.anzahlStimmen : 0
          const avgB = b.anzahlStimmen > 0 ? b.sterneSumme / b.anzahlStimmen : 0
          return avgB - avgA
        })
        .slice(0, 30)
        .map(e => e.rezept.name)
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: nwMtl,
        planWE: nwPw,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        neuTage: nwPw ? [...WOCHENTAGE] : WOCHENTAGE.slice(0, 5),
        wishes: (nextWeekData?.wishes ?? []).map(w => ({
          id: w.id, person: w.person, tag: 'alle', slot: 'Abend' as WochenSlot,
          type: 'ergaenzung' as const, text: w.text, postConfirm: false,
        })),
        familyPrompt,
        memberIds,
        lastDishes: mergedLastDishes,
        mahlzeitenKonfig: defaultMealConfig,
        ernährungsHinweis,
        vermeidenList: nwVermeidenList.length > 0 ? nwVermeidenList : undefined,
        rezeptbuchNamen: nwRezeptbuchNamen.length > 0 ? nwRezeptbuchNamen : undefined,
      })
      setNwPlanProgress(100)
      setNwPendingPlan(result)
      setNwPendingMeals(newMeals)
    } catch (e) {
      const rawMsg = e instanceof Error ? e.message : ''
      const code = rawMsg.startsWith('API_') ? rawMsg.slice(4) : null
      setNwPlanErrorCode(code)
      setNwPlanError(true)
    }
    setNwPlanLoading(false)
  }

  async function replanNwPendingSlot(tag: string, slot: WochenSlot, forceTyp?: 'leicht' | 'normal') {
    if (!nwPendingPlan) return
    const key = `${tag}-${slot}`
    setNwSlotLoading(key)
    const nwMtl = nwPlanSettings?.mittagsloseTage ?? mittagsloseTage
    const forceKonfig = forceTyp ? {
      ...(defaultMealConfig ?? {}),
      [tag]: { ...((defaultMealConfig ?? {})[tag] ?? { mittag: 'normal', abend: 'normal' }), [slot === 'Mittag' ? 'mittag' : 'abend']: forceTyp },
    } : defaultMealConfig
    try {
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: slot === 'Abend' ? [...new Set([...nwMtl, tag])] : nwMtl.filter(t => t !== tag),
        planWE: defaultPlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: nwPendingPlan.filter(e => !(e.tag === tag && e.slot === slot)),
        neuTage: [tag],
        familyPrompt,
        memberIds,
        mahlzeitenKonfig: forceKonfig,
        ernährungsHinweis,
      })
      const newEntry = result.find(e => e.tag === tag && e.slot === slot)
      if (newEntry) {
        setNwPendingPlan(prev => prev!.map(e => e.tag === tag && e.slot === slot ? newEntry : e))
        setNwPendingMeals(prev => ({ ...prev, ...newMeals }))
      }
    } catch {
      // silently fail
    }
    setNwSlotLoading(null)
  }

  async function festmachenNwPlan() {
    if (!nwPendingPlan || !onNextWeekDataChange) return
    setNwSaving(true)
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const migratedNwMeals = migrateMealsDataAddSlotKeys(nwPendingPlan, nwPendingMeals)
    const planSnapshot = [...nwPendingPlan]
    const mealsSnapshot = { ...migratedNwMeals }
    await onNextWeekDataChange({ plan: planSnapshot, mealsData: mealsSnapshot, planConfirmed: true, isDraft: false }, nextMonday)
    setNwPendingPlan(null)
    setNwPendingMeals({})
    setNwSaving(false)
    // Rezepte im Hintergrund nachgenerieren und Einkaufsliste sofort erstellen
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const pc = (tag: string, slot: WochenSlot) => getPersonCountForSlot(tag, slot, attendance, mbs)
    const freezerStr = getFreezerListString(freezerItems)
    const pantryStr = getPantryListString(pantryItems)
    const mon = nextMonday
    const saveChange = onNextWeekDataChange
    const genUpdate = onNwRecipeGenUpdate
    const seenG = new Set<string>()
    const missingCount = planSnapshot.filter(e => {
      if (seenG.has(e.gericht) || isFullRecipe(mealsSnapshot[e.gericht])) return false
      seenG.add(e.gericht); return true
    }).length
    if (missingCount > 0) genUpdate?.({ done: 0, total: missingCount })
    void loadMissingRecipes(
      planSnapshot, mealsSnapshot, freezerStr, pantryStr, familyPrompt, pc, allergenCheckMembers,
      missingCount > 0 ? (d, t) => genUpdate?.({ done: d, total: t }) : undefined,
    ).then(full => {
        if (missingCount > 0) genUpdate?.(null)
        const fullMigrated = migrateMealsDataAddSlotKeys(planSnapshot, full)
        const coverageDays = computeNextWeekCoverage(shoppingDays)
        const listDays = WOCHENTAGE.filter(d => planSnapshot.some(e => e.tag === d) && !coverageDays.includes(d))
        const list = generateShoppingList(planSnapshot, fullMigrated, listDays)
        void saveChange({ mealsData: fullMigrated, shoppingList: list, planConfirmed: true, isDraft: false }, mon)
      })
      .catch(() => { if (missingCount > 0) genUpdate?.(null) })
  }

  async function replanNwSlot(tag: string, slot: WochenSlot, forceTyp?: 'leicht' | 'normal') {
    if (!onNextWeekDataChange || !nextWeekData?.plan) return
    const key = `${tag}-${slot}`
    setNwSlotLoading(key)
    const nwMtl = nwPlanSettings?.mittagsloseTage ?? mittagsloseTage
    const forceKonfig = forceTyp ? {
      ...(defaultMealConfig ?? {}),
      [tag]: { ...((defaultMealConfig ?? {})[tag] ?? { mittag: 'normal', abend: 'normal' }), [slot === 'Mittag' ? 'mittag' : 'abend']: forceTyp },
    } : defaultMealConfig
    try {
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: slot === 'Abend' ? [...new Set([...nwMtl, tag])] : nwMtl.filter(t => t !== tag),
        planWE: defaultPlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: nextWeekData.plan.filter(e => !(e.tag === tag && e.slot === slot)),
        neuTage: [tag],
        familyPrompt,
        memberIds,
        mahlzeitenKonfig: forceKonfig,
        ernährungsHinweis,
      })
      const newEntry = result.find(e => e.tag === tag && e.slot === slot)
      if (newEntry) {
        const nextMonday = nextWeekStart ?? getNextMondayIso()
        const newPlan = nextWeekData.plan.map(e => e.tag === tag && e.slot === slot ? newEntry : e)
        await onNextWeekDataChange({ plan: newPlan, mealsData: { ...nextWeekData.mealsData, ...newMeals } }, nextMonday)
      }
    } catch {
      // silently fail
    }
    setNwSlotLoading(null)
  }

  function applyNwManualDish(tag: string, slot: WochenSlot, name: string, typ?: 'leicht' | 'normal') {
    if (!name.trim() || !onNextWeekDataChange || !nextWeekData?.plan) return
    const isConfirmed = nextWeekData.planConfirmed ?? false
    const bookEntry = rezeptbuchEntries.length ? findInRezeptbuch(name.trim(), rezeptbuchEntries) : undefined
    if (bookEntry) {
      const bookRezept: Rezept = { ...bookEntry.rezept, quelle: 'rezeptbuch' }
      const bookName = bookEntry.rezept.name
      const nextMonday = nextWeekStart ?? getNextMondayIso()
      setPendingBookConfirm({
        bookEntry,
        onConfirmWithBook: () => {
          const oldEntry = nextWeekData.plan!.find(e => e.tag === tag && e.slot === slot)
          const newPlan = nextWeekData.plan!.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: bookName, emoji: bookEntry.rezept.emoji ?? '🍽️', quelle: 'manuell', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
          )
          const newMeals = { ...(nextWeekData.mealsData ?? {}), [bookName]: bookRezept, [mealsKey(tag, slot)]: { ...bookRezept, fuerGericht: bookName } }
          const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: newMeals }
          if (isConfirmed && oldEntry && oldEntry.gericht !== bookName) {
            const { list: withoutOld } = removeShoppingItemsForDish(nextWeekData.shoppingList ?? [], tag, slot, oldEntry.gericht, false)
            const updatedEntry = { ...oldEntry, gericht: bookName, emoji: bookEntry.rezept.emoji ?? '🍽️', quelle: 'manuell' as const }
            toSave.shoppingList = [...withoutOld, ...generateItemsForEntry(updatedEntry, { [bookName]: bookRezept }, false)]
          }
          void onNextWeekDataChange(toSave, nextMonday)
          setNwEditMealKey(null); setNwMealSubMode(null); setNwManualDish(''); setNwManualDishTyp(null); setPendingBookConfirm(null)
        },
        onConfirmWithRemy: () => {
          const oldEntry = nextWeekData.plan!.find(e => e.tag === tag && e.slot === slot)
          const newPlan = nextWeekData.plan!.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
          )
          let newMealsData = nextWeekData.mealsData ?? {}
          if (!oldEntry || oldEntry.gericht !== name.trim()) {
            const { [mealsKey(tag, slot)]: _dropped, ...rest } = newMealsData
            newMealsData = rest
          }
          const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: newMealsData }
          if (isConfirmed && oldEntry && oldEntry.gericht !== name.trim()) {
            const { list } = removeShoppingItemsForDish(nextWeekData.shoppingList ?? [], tag, slot, oldEntry.gericht, false)
            toSave.shoppingList = list
          }
          void onNextWeekDataChange(toSave, nextMonday)
          setNwEditMealKey(null); setNwMealSubMode(null); setNwManualDish(''); setNwManualDishTyp(null); setPendingBookConfirm(null)
        },
      })
      return
    }
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const oldEntry = nextWeekData.plan.find(e => e.tag === tag && e.slot === slot)
    const newPlan = nextWeekData.plan.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
    )
    let newMealsData = nextWeekData.mealsData ?? {}
    if (!oldEntry || oldEntry.gericht !== name.trim()) {
      const { [mealsKey(tag, slot)]: _dropped, ...rest } = newMealsData
      newMealsData = rest
    }
    const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: newMealsData }
    if (isConfirmed && oldEntry && oldEntry.gericht !== name.trim()) {
      const { list } = removeShoppingItemsForDish(nextWeekData.shoppingList ?? [], tag, slot, oldEntry.gericht, false)
      toSave.shoppingList = list
    }
    void onNextWeekDataChange(toSave, nextMonday)
    setNwEditMealKey(null)
    setNwMealSubMode(null)
    setNwManualDish('')
    setNwManualDishTyp(null)
  }

  function applyNwPendingManualDish(tag: string, slot: WochenSlot, name: string) {
    if (!name.trim() || !nwPendingPlan) return
    const bookEntry = rezeptbuchEntries.length ? findInRezeptbuch(name.trim(), rezeptbuchEntries) : undefined
    if (bookEntry) {
      const bookName = bookEntry.rezept.name
      setPendingBookConfirm({
        bookEntry,
        onConfirmWithBook: () => {
          setNwPendingPlan(prev => prev!.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: bookName, emoji: bookEntry.rezept.emoji ?? '🍽️', quelle: 'manuell', ...(nwManualDishTyp ? { mahlzeitTyp: nwManualDishTyp } : {}) } : e
          ))
          setNwGerichtEditKey(null); setNwMealSubMode(null); setNwManualDish(''); setNwManualDishTyp(null); setPendingBookConfirm(null)
        },
        onConfirmWithRemy: () => {
          setNwPendingPlan(prev => prev!.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', ...(nwManualDishTyp ? { mahlzeitTyp: nwManualDishTyp } : {}) } : e
          ))
          setNwGerichtEditKey(null); setNwMealSubMode(null); setNwManualDish(''); setNwManualDishTyp(null); setPendingBookConfirm(null)
        },
      })
      return
    }
    setNwPendingPlan(prev => prev!.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', ...(nwManualDishTyp ? { mahlzeitTyp: nwManualDishTyp } : {}) } : e
    ))
    setNwGerichtEditKey(null)
    setNwMealSubMode(null)
    setNwManualDish('')
    setNwManualDishTyp(null)
  }

  function applyNwPendingStockItem(tag: string, slot: WochenSlot, name: string, emoji: string) {
    if (!nwPendingPlan) return
    setNwPendingPlan(prev => prev!.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name, emoji, quelle: 'vorrat' } : e
    ))
    setNwGerichtEditKey(null)
    setNwMealSubMode(null)
  }

  function applyNwStockItem(tag: string, slot: WochenSlot, name: string, emoji: string) {
    if (!onNextWeekDataChange || !nextWeekData?.plan) return
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const oldEntry = nextWeekData.plan.find(e => e.tag === tag && e.slot === slot)
    const newPlan = nextWeekData.plan.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name, emoji, quelle: 'vorrat' } : e
    )
    let newMealsData = nextWeekData.mealsData ?? {}
    if (!oldEntry || oldEntry.gericht !== name) {
      const { [mealsKey(tag, slot)]: _dropped, ...rest } = newMealsData
      newMealsData = rest
    }
    const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: newMealsData }
    if ((nextWeekData.planConfirmed ?? false) && oldEntry && oldEntry.gericht !== name) {
      const { list } = removeShoppingItemsForDish(nextWeekData.shoppingList ?? [], tag, slot, oldEntry.gericht, false)
      toSave.shoppingList = list
    }
    void onNextWeekDataChange(toSave, nextMonday)
    setNwEditMealKey(null)
    setNwMealSubMode(null)
  }

  async function applyNwErgaenzung(tag: string, slot: WochenSlot, text: string) {
    if (!onNextWeekDataChange || !text.trim()) return
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const label = `${tag} ${slot === 'Mittag' ? '☀️' : '🌙'}: ${text.trim()}`
    const newWish: NextWeekWish = { id: crypto.randomUUID(), person: currentUser!, text: label }
    await onNextWeekDataChange({ wishes: [...(nextWeekData?.wishes ?? []), newWish] }, nextMonday)
    setNwMealSubMode(null)
    setNwManualDish('')
  }

  function changeNwChef(tag: string, slot: WochenSlot, chef: Chef) {
    if (!onNextWeekDataChange || !nextWeekData?.plan) return
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const newPlan = nextWeekData.plan.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, chef } : e
    )
    void onNextWeekDataChange({ plan: newPlan, mealsData: nextWeekData.mealsData }, nextMonday)
  }

  async function replanSlot(tag: string, slot: WochenSlot, forceTyp?: 'leicht' | 'normal', extraHinweis?: string) {
    const key = `${tag}-${slot}`
    closeMealPanel()
    if (extraHinweis) skipNextShopWarnRef.current = true
    setSlotLoading(key)
    const forceKonfig = forceTyp ? {
      ...(defaultMealConfig ?? {}),
      [tag]: { ...((defaultMealConfig ?? {})[tag] ?? { mittag: 'normal', abend: 'normal' }), [slot === 'Mittag' ? 'mittag' : 'abend']: forceTyp },
    } : defaultMealConfig
    const augmentedPrompt = extraHinweis ? `${familyPrompt}\n\nHeute spontan: ${extraHinweis}` : familyPrompt
    try {
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: slot === 'Abend' ? [...new Set([...effectiveMtl, tag])] : effectiveMtl.filter(t => t !== tag),
        planWE: effectivePlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: weekPlan.filter(e => !(e.tag === tag && e.slot === slot)),
        neuTage: [tag],
        familyPrompt: augmentedPrompt,
        memberIds,
        gaesteProTag: gaesteProTag.filter(g => g.tag === tag).length > 0 ? gaesteProTag.filter(g => g.tag === tag) : undefined,
        mahlzeitenKonfig: forceKonfig,
        ernährungsHinweis,
      })
      const newEntry = result.find(e => e.tag === tag && e.slot === slot)
      if (newEntry) {
        const kept = weekPlan.filter(e => e.tag === tag && e.slot !== slot)
        setPendingDay({ tag, entries: [...kept, newEntry] })
        setPendingDayMeals(newMeals)
      }
    } catch {
      // silently fail
    }
    setSlotLoading(null)
  }

  function applyActiveManualDish(tag: string, slot: WochenSlot, name: string, typ?: 'leicht' | 'normal') {
    if (!name.trim()) return
    const bookEntry = rezeptbuchEntries.length ? findInRezeptbuch(name.trim(), rezeptbuchEntries) : undefined
    if (bookEntry) {
      const bookRezept: Rezept = { ...bookEntry.rezept, quelle: 'rezeptbuch' }
      const bookName = bookEntry.rezept.name
      setPendingBookConfirm({
        bookEntry,
        onConfirmWithBook: () => {
          const newPlan = weekPlan.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: bookName, emoji: bookEntry.rezept.emoji ?? '🍽️', quelle: 'manuell', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
          )
          const newMeals = { ...mealsData, [bookName]: bookRezept, [mealsKey(tag, slot)]: { ...bookRezept, fuerGericht: bookName } }
          onWeekPlanChange(newPlan, newMeals).catch(() => {
            setSaveFeedback('Speichern fehlgeschlagen – bitte Seite neu laden.')
            setTimeout(() => setSaveFeedback(null), 5000)
          })
          setPendingBookConfirm(null); closeMealPanel(); if (tag === today) setShopWarningKey(`${tag}-${slot}`)
        },
        onConfirmWithRemy: () => {
          const oldEntry = weekPlan.find(e => e.tag === tag && e.slot === slot)
          const newPlan = weekPlan.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
          )
          let newMeals = mealsData
          if (!oldEntry || oldEntry.gericht !== name.trim()) {
            const { [mealsKey(tag, slot)]: _slotDrop, ...rest } = newMeals
            newMeals = rest
          }
          if (oldEntry && oldEntry.gericht !== name.trim() && !weekPlan.some(e => !(e.tag === tag && e.slot === slot) && e.gericht === oldEntry.gericht)) {
            const { [oldEntry.gericht]: _dropped, ...rest } = newMeals
            newMeals = rest
          }
          onWeekPlanChange(newPlan, newMeals).catch(() => {
            setSaveFeedback('Speichern fehlgeschlagen – bitte Seite neu laden.')
            setTimeout(() => setSaveFeedback(null), 5000)
          })
          setPendingBookConfirm(null); closeMealPanel(); if (tag === today) setShopWarningKey(`${tag}-${slot}`)
        },
      })
      return
    }
    const oldEntry = weekPlan.find(e => e.tag === tag && e.slot === slot)
    const newPlan = weekPlan.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
    )
    let newMeals = mealsData
    if (!oldEntry || oldEntry.gericht !== name.trim()) {
      const { [mealsKey(tag, slot)]: _slotDrop, ...rest } = newMeals
      newMeals = rest
    }
    if (oldEntry && oldEntry.gericht !== name.trim() && !weekPlan.some(e => !(e.tag === tag && e.slot === slot) && e.gericht === oldEntry.gericht)) {
      const { [oldEntry.gericht]: _dropped, ...rest } = newMeals
      newMeals = rest
    }
    onWeekPlanChange(newPlan, newMeals).catch(() => {
      setSaveFeedback('Speichern fehlgeschlagen – bitte Seite neu laden.')
      setTimeout(() => setSaveFeedback(null), 5000)
    })
    closeMealPanel()
    if (tag === today) setShopWarningKey(`${tag}-${slot}`)
  }

  function applyActiveStockItem(tag: string, slot: WochenSlot, name: string, emoji: string) {
    const oldEntry = weekPlan.find(e => e.tag === tag && e.slot === slot)
    const newPlan = weekPlan.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name, emoji, quelle: 'vorrat' } : e
    )
    let newMeals = mealsData
    if (!oldEntry || oldEntry.gericht !== name) {
      const { [mealsKey(tag, slot)]: _dropped, ...rest } = mealsData
      newMeals = rest
    }
    onWeekPlanChange(newPlan, newMeals).catch(() => {
      setSaveFeedback('Speichern fehlgeschlagen – bitte Seite neu laden.')
      setTimeout(() => setSaveFeedback(null), 5000)
    })
    closeMealPanel()
  }

  function applyNewManualDish(tag: string, slot: WochenSlot, name: string) {
    if (!name.trim()) return
    const newEntry = { tag, slot, gericht: name.trim(), emoji: '🍽️', quelle: 'manuell', chef: wochenchef, minuten: 30 }
    void onWeekPlanChange([...weekPlan, newEntry], mealsData)
    closeMealPanel()
    if (tag === today) setShopWarningKey(`${tag}-${slot}`)
  }

  function applyNewStockItem(tag: string, slot: WochenSlot, name: string, emoji: string) {
    const newEntry = { tag, slot, gericht: name, emoji, quelle: 'vorrat', chef: wochenchef, minuten: 30 }
    void onWeekPlanChange([...weekPlan, newEntry], mealsData)
    closeMealPanel()
  }

  function openWishForm(tag: string, slot: WochenSlot) { setWishFormKey(`${tag}-${slot}`); setGerichtEditKey(null); setMealSubMode(null) }
  function closeWishForm() { setWishFormKey(null) }

  async function handleWishSubmit(wish: Wish) {
    if (planConfirmed && currentUser === wochenchef && wish.type === 'ergaenzung') {
      const meal = weekPlan.find(e => e.tag === wish.tag && e.slot === wish.slot)
      const newItems: ShoppingItem[] = wish.text.split(/[,;]/).map(s => s.trim()).filter(Boolean).map(part => ({
        id: crypto.randomUUID(), name: part, menge: '', kategorie: 'Sonstiges',
        erledigt: false, tag: wish.tag, slot: wish.slot, gericht: meal?.gericht,
      }))
      if (newItems.length > 0) await onShoppingListChange([...shoppingList, ...newItems])
      const filtered = wishes.filter(w => !(
        w.person === wish.person && w.tag === wish.tag && w.slot === wish.slot && w.type === wish.type
      ))
      await onWishesChange([...filtered, wish])
      closeWishForm()
      return
    }
    const tagged = planConfirmed ? { ...wish, postConfirm: true } : wish
    const filtered = wishes.filter(w => !(
      w.person === wish.person && w.tag === wish.tag && w.slot === wish.slot && w.type === wish.type
    ))
    await onWishesChange([...filtered, tagged])
    closeWishForm()
  }

  async function removeWish(id: string) {
    await onWishesChange(wishes.filter(w => w.id !== id))
  }

  const [chefPickerKey, setChefPickerKey] = useState<string | null>(null)
  const [editMealKey, setEditMealKey] = useState<string | null>(null)
  const [mealSubMode, setMealSubMode] = useState<SubMode | null>(null)
  const [mealErgSaved, setMealErgSaved] = useState(false)
  const [mealEigenPerson, setMealEigenPerson] = useState<string | null>(null)
  const [manualDishInput, setManualDishInput] = useState('')
  const [manualDishTyp, setManualDishTyp] = useState<'leicht' | 'normal' | null>(null)
  const [attendanceEditKey, setAttendanceEditKey] = useState<string | null>(null)
  const [gerichtEditKey, setGerichtEditKey] = useState<string | null>(null)
  const [rezeptbuchSelect, setRezeptbuchSelect] = useState<{ tag: string; slot: 'Mittag' | 'Abend'; applyFn: (sel: RezeptSelection) => void } | null>(null)
  const [pendingSwapSource, setPendingSwapSource] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [nwPendingSwapSource, setNwPendingSwapSource] = useState<{ tag: string; slot: WochenSlot; entry: WeekPlanEntry } | null>(null)
  const [nwManualDishTyp, setNwManualDishTyp] = useState<'leicht' | 'normal' | null>(null)
  const [schnellaktionKey, setSchnellaktionKey] = useState<string | null>(null)
  const [schnellSub, setSchnellSub] = useState<'falltAus' | 'koch' | 'schnell' | 'reste' | 'eigen' | null>(null)
  const [schnellStreichenConfirm, setSchnellStreichenConfirm] = useState<string | null>(null)
  const [schnellRestePersonen, setSchnellRestePersonen] = useState<string[]>([])
  const [schnellResteZielKey, setSchnellResteZielKey] = useState<string | null>(null)
  const [schnellEigenPerson, setSchnellEigenPerson] = useState<string | null>(null)
  const [schnellEigenText, setSchnellEigenText] = useState('')
  const [gerichtVorschlagKey, setGerichtVorschlagKey] = useState<string | null>(null)
  const [gerichtVorschlagText, setGerichtVorschlagText] = useState('')
  const [nwGerichtVorschlagKey, setNwGerichtVorschlagKey] = useState<string | null>(null)
  const [nwGerichtVorschlagText, setNwGerichtVorschlagText] = useState('')
  const [rejectReasonId, setRejectReasonId] = useState<string | null>(null)
  const [rejectReasonText, setRejectReasonText] = useState('')

  function getSlotAnwesend(tag: string, slot: WochenSlot): Chef[] {
    const allChefs = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
    const day = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
    if (!day) return allChefs
    if (slot === 'Mittag') return (day.mittagAnwesend as Chef[] | undefined) ?? (day.anwesend as Chef[] | undefined) ?? allChefs
    return (day.abendAnwesend as Chef[] | undefined) ?? (day.anwesend as Chef[] | undefined) ?? allChefs
  }

  async function changeGaeste(tag: string, delta: number) {
    const allChefs = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
    const existing = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
    const base: DayAttendance = existing
      ? {
          tag,
          mittagAnwesend: (existing.mittagAnwesend as Chef[] | undefined) ?? (existing.anwesend as Chef[] | undefined) ?? allChefs,
          abendAnwesend: (existing.abendAnwesend as Chef[] | undefined) ?? (existing.anwesend as Chef[] | undefined) ?? allChefs,
          gaeste: (existing.gaeste as number | undefined) ?? 0,
        }
      : { tag, mittagAnwesend: allChefs, abendAnwesend: allChefs, gaeste: 0 }
    const newGaeste = Math.max(0, (base.gaeste ?? 0) + delta)
    await onAttendanceChange([...attendance.filter(a => a.tag !== tag), { ...base, gaeste: newGaeste }])
  }

  async function toggleSlotAttendance(tag: string, slot: WochenSlot, chef: Chef) {
    const allChefs = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
    const existing = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
    const base: DayAttendance = existing
      ? {
          tag,
          mittagAnwesend: (existing.mittagAnwesend as Chef[] | undefined) ?? (existing.anwesend as Chef[] | undefined) ?? allChefs,
          abendAnwesend: (existing.abendAnwesend as Chef[] | undefined) ?? (existing.anwesend as Chef[] | undefined) ?? allChefs,
          gaeste: (existing.gaeste as number | undefined) ?? 0,
        }
      : { tag, mittagAnwesend: allChefs, abendAnwesend: allChefs, gaeste: 0 }
    const field = slot === 'Mittag' ? 'mittagAnwesend' : 'abendAnwesend'
    const current = base[field]
    const removing = current.includes(chef)
    const next = removing ? current.filter(c => c !== chef) : [...current, chef]
    const newAttendance = [...attendance.filter(a => a.tag !== tag), { ...base, [field]: next }]
    await onAttendanceChange(newAttendance)
    if (planConfirmed && !shopDone) {
      const e = weekPlan.find(e => e.tag === tag && e.slot === slot)
      if (e) {
        const mbs = members.length ? members : DEFAULT_MEMBERS
        const oldTotal = Math.max(1, getPersonCountForSlot(tag, slot, attendance, mbs))
        const newTotal = Math.max(1, getPersonCountForSlot(tag, slot, newAttendance, mbs))
        const excl = Object.keys({ ...normalizeEigenesEssen(e.eigenesEssen), ...(e.resteEsser ?? {}) }).length
        const oldEff = Math.max(1, oldTotal - excl)
        const newEff = Math.max(1, newTotal - excl)
        if (oldEff !== newEff) {
          const personName = personNames[chef] ?? chef
          const rezept = getMeal(mealsData, tag, slot, e.gericht)
          const { list: adjusted, changed } = adjustPersonSlotChange(
            { list: shoppingList, tag, slot, personName, oldEff, newEff, removing, rezept, gericht: e.gericht }
          )
          if (changed) await onShoppingListChange(adjusted)
        }
      }
    }
  }

  function getNwSlotAnwesend(tag: string, slot: WochenSlot): Chef[] {
    const allChefs = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
    const days = nextWeekData?.attendance ?? []
    const day = days.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
    if (!day) return allChefs
    if (slot === 'Mittag') return (day.mittagAnwesend as Chef[] | undefined) ?? allChefs
    return (day.abendAnwesend as Chef[] | undefined) ?? allChefs
  }

  async function toggleNwSlotAttendance(tag: string, slot: WochenSlot, chef: Chef) {
    if (!onNextWeekDataChange) return
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const allChefs = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
    const days = nextWeekData?.attendance ?? []
    const existing = days.find(a => a.tag === tag)
    const base: DayAttendance = existing
      ? { ...existing }
      : { tag, mittagAnwesend: allChefs, abendAnwesend: allChefs, gaeste: 0 }
    const field = slot === 'Mittag' ? 'mittagAnwesend' : 'abendAnwesend'
    const current = base[field]
    const removing = current.includes(chef)
    const next = removing ? current.filter(c => c !== chef) : [...current, chef]
    const newAttendance = [...days.filter(a => a.tag !== tag), { ...base, [field]: next }]
    let toSave: Parameters<NonNullable<typeof onNextWeekDataChange>>[0] = { attendance: newAttendance }
    if (nextWeekData?.planConfirmed) {
      const e = nextWeekData?.plan?.find(e => e.tag === tag && e.slot === slot)
      if (e) {
        const mbs = members.length ? members : DEFAULT_MEMBERS
        const oldTotal = Math.max(1, getPersonCountForSlot(tag, slot, days, mbs))
        const newTotal = Math.max(1, getPersonCountForSlot(tag, slot, newAttendance, mbs))
        const excl = Object.keys({ ...normalizeEigenesEssen(e.eigenesEssen), ...(e.resteEsser ?? {}) }).length
        const oldEff = Math.max(1, oldTotal - excl)
        const newEff = Math.max(1, newTotal - excl)
        if (oldEff !== newEff) {
          const personName = personNames[chef] ?? chef
          const rezept = getMeal(nextWeekData.mealsData ?? {}, tag, slot, e.gericht)
          const { list: adjusted, changed } = adjustPersonSlotChange(
            { list: nextWeekData.shoppingList ?? [], tag, slot, personName, oldEff, newEff, removing, rezept, gericht: e.gericht }
          )
          if (changed) toSave = { ...toSave, shoppingList: adjusted }
        }
      }
    }
    await onNextWeekDataChange(toSave, nextMonday)
  }

  function closeMealPanel() {
    setEditMealKey(null)
    setGerichtEditKey(null)
    setChefPickerKey(null)
    setMealSubMode(null)
    setManualDishInput('')
    setManualDishTyp(null)
    setPendingDay(null)
    setPendingDayMeals({})
    setSchnellaktionKey(null)
    setSchnellSub(null)
    setSchnellStreichenConfirm(null)
    setSchnellRestePersonen([])
    setSchnellResteZielKey(null)
    setSchnellEigenPerson(null)
    setSchnellEigenText('')
    setMealEigenPerson(null)
  }

  function toggleEditMeal(key: string) {
    if (editMealKey === key) { closeMealPanel(); return }
    setEditMealKey(key)
    setChefPickerKey(null)
    setMealSubMode(null)
    setManualDishInput('')
  }

  function changePendingChef(tag: string, slot: WochenSlot, chef: Chef) {
    setPendingPlan(prev => prev.map(e => e.tag === tag && e.slot === slot ? { ...e, chef } : e))
    closeMealPanel()
  }

  async function changeActiveChef(tag: string, slot: WochenSlot, chef: Chef) {
    const currentEntry = weekPlan.find(e => e.tag === tag && e.slot === slot)
    if (currentEntry?.chef === chef) { closeMealPanel(); return }
    closeMealPanel()
    if (canEditWeek(currentUser, 'cw')) {
      const newPlan = weekPlan.map(e => e.tag === tag && e.slot === slot ? { ...e, chef } : e)
      await onWeekPlanChange(newPlan, mealsData)
    } else {
      // Nur Chef-Änderung als Proposal – kein Gericht-Snapshot, damit Gericht-Wünsche unabhängig bleiben
      await onProposalsChange([...proposals, {
        id: crypto.randomUUID(),
        tag,
        slot,
        vonChef: currentUser,
        fuerChef: getWochenchef('cw'),
        newChef: chef,
        createdAt: new Date().toISOString(),
        weekStart: cwStart,
      }])
    }
  }

  function schnellBtn(active: boolean) {
    return {
      flex: 1,
      minWidth: 46,
      padding: '7px 4px',
      border: `1px solid ${active ? '#D97706' : '#e5e7eb'}`,
      borderRadius: 8,
      background: active ? '#FEF3C7' : 'white',
      color: active ? '#92400E' : '#555',
      fontSize: 11,
      fontWeight: active ? 700 : 400,
      cursor: 'pointer' as const,
    }
  }

  function renderSchnellaktion(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (!planConfirmed) return null
    if (tag !== today && tag !== tomorrow) return null
    if (swapSource || moveSource) return null
    const key = `${tag}-${slot}`
    const isOpen = schnellaktionKey === key
    const slotAnwesend = getSlotAnwesend(tag, slot)
    const canDirectEdit = canEditWeek(currentUser, 'cw')
    return (
      <div style={{ borderTop: '1px solid #f5f5f5' }}>
        <button
          onClick={() => {
            if (isOpen) { setSchnellaktionKey(null); setSchnellSub(null); setSchnellStreichenConfirm(null) }
            else { setSchnellaktionKey(key); setSchnellSub(null); setSchnellStreichenConfirm(null); setGerichtEditKey(null); setEditMealKey(null) }
          }}
          style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isOpen ? '#D97706' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
        >
          <span>⚡</span><span>Heute anders?</span>
          {tag === tomorrow && <span style={{ fontSize: 9, color: '#ccc' }}>&nbsp;(morgen)</span>}
        </button>
        {isOpen && (
          <div style={{ padding: '0 12px 10px' }}>
            <div style={{ display: 'flex', gap: 4, marginBottom: schnellSub ? 8 : 0 }}>
              <button onClick={() => { setSchnellSub(schnellSub === 'falltAus' ? null : 'falltAus'); setSchnellStreichenConfirm(null) }} style={schnellBtn(schnellSub === 'falltAus')}>✗ Fällt aus</button>
              <button onClick={() => { setSchnellSub(schnellSub === 'koch' ? null : 'koch'); setSchnellStreichenConfirm(null) }} style={schnellBtn(schnellSub === 'koch')}>👤 Koch</button>
              {canDirectEdit && <button onClick={() => { setSchnellSub(schnellSub === 'schnell' ? null : 'schnell'); setSchnellStreichenConfirm(null) }} style={schnellBtn(schnellSub === 'schnell')}>⚡ Schnell</button>}
              <button onClick={() => {
                if (schnellSub === 'reste') { setSchnellSub(null) } else {
                  setSchnellSub('reste'); setSchnellStreichenConfirm(null); setSchnellRestePersonen([])
                  const curIdx = WOCHENTAGE.indexOf(tag)
                  const first = weekPlan.filter(e => {
                    const ei = WOCHENTAGE.indexOf(e.tag)
                    return ei > curIdx || (ei === curIdx && e.slot === 'Abend' && slot === 'Mittag')
                  }).sort((a, b) => {
                    const ai = WOCHENTAGE.indexOf(a.tag); const bi = WOCHENTAGE.indexOf(b.tag)
                    return ai !== bi ? ai - bi : (a.slot === 'Mittag' ? -1 : 1)
                  })[0]
                  setSchnellResteZielKey(first ? `${first.tag}|${first.slot}` : null)
                }
              }} style={schnellBtn(schnellSub === 'reste')}>🍲 Reste</button>
              <button onClick={() => { setSchnellSub(schnellSub === 'eigen' ? null : 'eigen'); setSchnellStreichenConfirm(null) }} style={schnellBtn(schnellSub === 'eigen')}>🙋 Ich</button>
            </div>
            {schnellSub === 'falltAus' && (
              <div>
                {schnellStreichenConfirm === key ? (
                  <div>
                    <div style={{ fontSize: 11, color: '#B91C1C', marginBottom: 6 }}>
                      {canDirectEdit ? 'Gericht wirklich entfernen?' : 'Entfernen beim Wochenchef vorschlagen?'}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        onClick={() => { void handleRemoveRequest(tag, slot, entry); setSchnellaktionKey(null); setSchnellSub(null); setSchnellStreichenConfirm(null) }}
                        style={{ flex: 2, padding: '7px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer' as const }}
                      >{canDirectEdit ? '🗑 Ja, entfernen' : '📤 Ja, vorschlagen'}</button>
                      <button
                        onClick={() => setSchnellStreichenConfirm(null)}
                        style={{ flex: 1, padding: '7px', border: '1px solid #ddd', borderRadius: 7, background: 'white', fontSize: 11, color: '#888', cursor: 'pointer' as const }}
                      >Nein</button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      onClick={() => { setMoveSource({ tag, slot, entry }); setRemoveConfirmKey(null); setSchnellaktionKey(null); setSchnellSub(null); setSchnellStreichenConfirm(null) }}
                      style={{ flex: 1, padding: '7px 6px', border: '1px solid #ddd', borderRadius: 8, background: 'white', color: '#444', fontSize: 11, cursor: 'pointer' as const }}
                    >→ Verschieben</button>
                    <button
                      onClick={() => setSchnellStreichenConfirm(key)}
                      style={{ flex: 1, padding: '7px 6px', border: '1px solid #FECACA', borderRadius: 8, background: '#FEF2F2', color: '#DC2626', fontSize: 11, cursor: 'pointer' as const }}
                    >🗑 Streichen</button>
                  </div>
                )}
              </div>
            )}
            {schnellSub === 'koch' && (
              <div>
                {!canDirectEdit && <div style={{ fontSize: 10, color: '#92400E', marginBottom: 4 }}>⏳ Vorschlag an {personNames[wochenchef]}</div>}
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  {(members.length ? members : DEFAULT_MEMBERS).map(m => {
                    const isPresent = slotAnwesend.includes(m.id as Chef)
                    const isCurrent = entry.chef === m.id
                    return (
                      <button
                        key={m.id}
                        disabled={isCurrent}
                        onClick={() => void changeActiveChef(tag, slot, m.id as Chef)}
                        style={{ padding: '6px 10px', borderRadius: 8, border: `1px solid ${isCurrent ? '#e5e7eb' : isPresent ? '#1D9E75' : '#e5e7eb'}`, background: isCurrent ? '#f5f5f5' : isPresent ? '#E1F5EE' : 'white', color: isCurrent ? '#bbb' : isPresent ? '#0F6E56' : '#444', fontSize: 12, fontWeight: isPresent ? 600 : 400, cursor: isCurrent ? 'default' as const : 'pointer' as const }}
                      >{m.name || m.id}</button>
                    )
                  })}
                </div>
              </div>
            )}
            {schnellSub === 'schnell' && canDirectEdit && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <button
                  disabled={slotLoading !== null || dayLoading !== null}
                  onClick={() => replanSlot(tag, slot, 'leicht', 'Bitte nur ein schnelles Gericht (max. 15 Minuten), das sich spontan zubereiten lässt.')}
                  style={{ padding: '8px 10px', border: '1px solid #D97706', borderRadius: 8, background: slotLoading !== null ? '#f5f5f5' : '#FFFBEB', color: slotLoading !== null ? '#bbb' : '#92400E', fontSize: 11, fontWeight: 600, cursor: slotLoading !== null ? 'default' as const : 'pointer' as const, textAlign: 'left' as const }}
                >⚡ Rémy, schnell bitte!</button>
                <button
                  onClick={() => { setMoveSource({ tag, slot, entry }); setRemoveConfirmKey(null); setSchnellaktionKey(null); setSchnellSub(null) }}
                  style={{ padding: '8px 10px', border: '1px solid #ddd', borderRadius: 8, background: 'white', color: '#444', fontSize: 11, cursor: 'pointer' as const, textAlign: 'left' as const }}
                >→ Original verschieben</button>
              </div>
            )}
            {schnellSub === 'reste' && (() => {
              const curIdx = WOCHENTAGE.indexOf(tag)
              const futureMeals = weekPlan.filter(e => {
                const ei = WOCHENTAGE.indexOf(e.tag)
                return ei > curIdx || (ei === curIdx && e.slot === 'Abend' && slot === 'Mittag')
              }).sort((a, b) => {
                const ai = WOCHENTAGE.indexOf(a.tag); const bi = WOCHENTAGE.indexOf(b.tag)
                return ai !== bi ? ai - bi : (a.slot === 'Mittag' ? -1 : 1)
              })
              const canSave = schnellRestePersonen.length > 0 && schnellResteZielKey !== null
              return (
                <div>
                  <div style={{ fontSize: 10, color: '#888', marginBottom: 4 }}>Für wen? (Reste von {entry.emoji} {entry.gericht})</div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' as const, marginBottom: 8 }}>
                    {(members.length ? members : DEFAULT_MEMBERS).map(m => {
                      const sel = schnellRestePersonen.includes(m.id)
                      return (
                        <button key={m.id}
                          onClick={() => setSchnellRestePersonen(p => sel ? p.filter(x => x !== m.id) : [...p, m.id])}
                          style={{ padding: '5px 10px', borderRadius: 8, border: `1px solid ${sel ? '#D97706' : '#e5e7eb'}`, background: sel ? '#FEF3C7' : 'white', color: sel ? '#92400E' : '#444', fontSize: 11, fontWeight: sel ? 700 : 400, cursor: 'pointer' as const }}
                        >{m.name || m.id}</button>
                      )
                    })}
                  </div>
                  <div style={{ fontSize: 10, color: '#888', marginBottom: 4 }}>Wann essen?</div>
                  {futureMeals.length === 0
                    ? <div style={{ fontSize: 10, color: '#bbb', marginBottom: 6 }}>Keine weiteren Mahlzeiten diese Woche</div>
                    : <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' as const, marginBottom: 8 }}>
                        {futureMeals.map(fm => {
                          const fmKey = `${fm.tag}|${fm.slot}`
                          const isSel = schnellResteZielKey === fmKey
                          return (
                            <button key={fmKey}
                              onClick={() => setSchnellResteZielKey(fmKey)}
                              style={{ padding: '5px 8px', borderRadius: 8, border: `2px solid ${isSel ? '#D97706' : '#e5e7eb'}`, background: isSel ? '#FEF3C7' : 'white', color: isSel ? '#92400E' : '#444', fontSize: 10, fontWeight: isSel ? 700 : 400, cursor: 'pointer' as const }}
                            >{TAG_SHORT[fm.tag] ?? fm.tag} {fm.slot === 'Mittag' ? '☀️' : '🌙'}</button>
                          )
                        })}
                      </div>
                  }
                  <button
                    disabled={!canSave}
                    onClick={() => {
                      if (!schnellResteZielKey || schnellRestePersonen.length === 0) return
                      const [zielTag, zielSlot] = schnellResteZielKey.split('|')
                      const zielEntry = weekPlan.find(e => e.tag === zielTag && e.slot === zielSlot)
                      if (!zielEntry) return
                      const beschreibung = `Reste ${entry.emoji} ${entry.gericht}`
                      const newResteEsser = { ...(zielEntry.resteEsser ?? {}) }
                      schnellRestePersonen.forEach(p => { newResteEsser[p] = beschreibung })
                      void updateEntryWithShoppingRescale(zielTag, zielSlot as WochenSlot, { resteEsser: newResteEsser })
                      setSchnellRestePersonen([]); setSchnellResteZielKey(null); setSchnellaktionKey(null); setSchnellSub(null)
                    }}
                    style={{ width: '100%', padding: '8px', background: canSave ? '#FFFBEB' : '#f5f5f5', color: canSave ? '#92400E' : '#bbb', border: `1px solid ${canSave ? '#D97706' : '#e5e7eb'}`, borderRadius: 8, fontSize: 11, fontWeight: 600, cursor: canSave ? 'pointer' as const : 'default' as const }}
                  >🍲 Reste eintragen</button>
                </div>
              )
            })()}
            {schnellSub === 'eigen' && (() => {
              const eigenesEssenNorm = normalizeEigenesEssen(entry.eigenesEssen)
              const allExcluded = new Set([...Object.keys(eigenesEssenNorm), ...Object.keys(entry.resteEsser ?? {})])
              const niemandIsstMit = slotAnwesend.length > 0 && slotAnwesend.every(p => allExcluded.has(p))
              const saveEigen = (personId: string, text: string) => {
                void applyActiveEigen(tag, slot, personId, text)
              }
              return (
                <div>
                  {niemandIsstMit && (
                    <div style={{ fontSize: 11, color: '#B91C1C', marginBottom: 6 }}>
                      ⚠️ Niemand isst mehr mit – Gericht entfernen?
                      <button onClick={() => { void handleRemoveRequest(tag, slot, entry); setSchnellaktionKey(null); setSchnellSub(null) }}
                        style={{ marginLeft: 8, padding: '2px 8px', border: '1px solid #DC2626', borderRadius: 6, background: '#FEF2F2', color: '#DC2626', fontSize: 10, fontWeight: 600, cursor: 'pointer' as const }}
                      >Ja</button>
                    </div>
                  )}
                  {Object.keys(eigenesEssenNorm).length > 0 && (
                    <div style={{ marginBottom: 6 }}>
                      {Object.entries(eigenesEssenNorm).map(([p, t]) => {
                        const m = activeMembers.find(m => m.id === p)
                        const allergien = m?.allergien ?? []
                        return (
                          <div key={p} style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 3, gap: 4 }}>
                            <div style={{ fontSize: 11, color: '#555', flex: 1 }}>
                              🙋 {personNames[p] ?? p}{t ? `: ${t}` : ''}
                              {allergien.length > 0 && <span style={{ color: '#D97706' }}> · beachten: {allergien.join(', ')}</span>}
                            </div>
                            <button
                              onClick={() => { void clearActiveEigen(tag, slot, p) }}
                              style={{ flexShrink: 0, padding: '2px 6px', border: '1px solid #FECACA', borderRadius: 6, background: '#FEF2F2', color: '#DC2626', fontSize: 11, fontWeight: 700, cursor: 'pointer' as const, lineHeight: 1.2 }}
                            >✕</button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                  {canDirectEdit ? (
                    <div>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' as const, marginBottom: 6 }}>
                        {(members.length ? members : DEFAULT_MEMBERS).map(m => {
                          const hasOwn = !!eigenesEssenNorm[m.id]
                          return (
                            <button
                              key={m.id}
                              onClick={() => { setSchnellEigenPerson(schnellEigenPerson === m.id ? null : m.id); setSchnellEigenText('') }}
                              style={{ padding: '5px 9px', border: `1px solid ${schnellEigenPerson === m.id ? '#D97706' : hasOwn ? '#1D9E75' : '#e5e7eb'}`, borderRadius: 8, background: schnellEigenPerson === m.id ? '#FEF3C7' : hasOwn ? '#E1F5EE' : 'white', color: schnellEigenPerson === m.id ? '#92400E' : hasOwn ? '#0F6E56' : '#444', fontSize: 11, cursor: 'pointer' as const, fontWeight: schnellEigenPerson === m.id ? 700 : 400 }}
                            >{m.name || m.id}</button>
                          )
                        })}
                      </div>
                      {schnellEigenPerson && (() => {
                        const selMember = activeMembers.find(m => m.id === schnellEigenPerson)
                        const allergien = selMember?.allergien ?? []
                        return (
                          <div>
                            {allergien.length > 0 && (
                              <div style={{ fontSize: 10, color: '#D97706', marginBottom: 4 }}>⚠️ {selMember?.name ?? schnellEigenPerson}: {allergien.join(', ')}</div>
                            )}
                            <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                              <input
                                value={schnellEigenText}
                                onChange={ev => setSchnellEigenText(ev.target.value)}
                                placeholder="Was isst du? (optional)"
                                style={{ flex: 1, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 8, fontSize: 11 }}
                              />
                              <button
                                onClick={() => saveEigen(schnellEigenPerson, schnellEigenText.trim())}
                                style={{ padding: '6px 12px', border: '1px solid #D97706', borderRadius: 8, background: '#FFFBEB', color: '#92400E', fontSize: 11, fontWeight: 600, cursor: 'pointer' as const }}
                              >🙋 OK</button>
                            </div>
                          </div>
                        )
                      })()}
                    </div>
                  ) : (
                    <div>
                      {eigenesEssenNorm[currentUser!] === undefined && (() => {
                        const selMember = activeMembers.find(m => m.id === currentUser)
                        const allergien = selMember?.allergien ?? []
                        return (
                          <div>
                            {allergien.length > 0 && (
                              <div style={{ fontSize: 10, color: '#D97706', marginBottom: 4 }}>⚠️ Deine Allergien: {allergien.join(', ')}</div>
                            )}
                            <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                              <input
                                value={schnellEigenText}
                                onChange={ev => setSchnellEigenText(ev.target.value)}
                                placeholder="Was isst du? (optional)"
                                style={{ flex: 1, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 8, fontSize: 11 }}
                              />
                              <button
                                onClick={() => { saveEigen(currentUser!, schnellEigenText.trim()); setSchnellaktionKey(null); setSchnellSub(null) }}
                                style={{ padding: '6px 12px', border: '1px solid #D97706', borderRadius: 8, background: '#FFFBEB', color: '#92400E', fontSize: 11, fontWeight: 600, cursor: 'pointer' as const }}
                              >🙋 Speichern</button>
                            </div>
                          </div>
                        )
                      })()}
                    </div>
                  )}
                </div>
              )
            })()}
          </div>
        )}
      </div>
    )
  }

  async function acceptProposal(proposal: ChangeProposal) {
    // Fallback für alte DB-Proposals die noch `entry` statt `newChef` haben
    const chef = proposal.newChef ?? (proposal as unknown as Record<string, WeekPlanEntry>).entry?.chef
    if (!chef) return
    const newPlan = weekPlan.map(e =>
      e.tag === proposal.tag && e.slot === proposal.slot ? { ...e, chef } : e
    )
    await onWeekPlanChange(newPlan, mealsData)
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
  }

  async function updateWeekEntry(tag: string, slot: WochenSlot, updates: Partial<WeekPlanEntry>) {
    const newPlan = weekPlan.map(e => e.tag === tag && e.slot === slot ? { ...e, ...updates } : e)
    await onWeekPlanChange(newPlan, mealsData)
  }

  function applyRatioToMenge(menge: string, ratio: number): string {
    const m = menge.trim()
    const match = m.match(/^(\d+(?:[.,]\d+)?)\s*(.*)$/)
    if (!match) return m
    const val = parseFloat(match[1].replace(',', '.'))
    if (!val) return m
    const newVal = Math.round(val * ratio * 10) / 10
    const formatted = Number.isInteger(newVal) ? String(newVal) : String(newVal)
    return match[2] ? formatted + ' ' + match[2] : formatted
  }

  async function updateEntryWithShoppingRescale(tag: string, slot: WochenSlot, updates: Partial<WeekPlanEntry>) {
    const entry = weekPlan.find(e => e.tag === tag && e.slot === slot)
    if (!entry) { await updateWeekEntry(tag, slot, updates); return }
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const totalPersonCount = Math.max(1, getPersonCountForSlot(tag, slot, attendance, mbs))
    const oldExcluded = Object.keys({ ...normalizeEigenesEssen(entry.eigenesEssen), ...(entry.resteEsser ?? {}) }).length
    const merged = { ...entry, ...updates }
    const newExcluded = Object.keys({ ...normalizeEigenesEssen(merged.eigenesEssen), ...(merged.resteEsser ?? {}) }).length
    await updateWeekEntry(tag, slot, updates)
    if (oldExcluded === newExcluded) return
    const oldEff = Math.max(1, totalPersonCount - oldExcluded)
    const newEff = Math.max(1, totalPersonCount - newExcluded)
    if (oldEff === newEff) return
    if (shopDone) return  // hint shown on card
    const ratio = newEff / oldEff
    const anyModifiable = shoppingList.some(item => item.tag === tag && item.slot === slot && !item.erledigt)
    if (!anyModifiable) return
    const newList = shoppingList.map(item => {
      if (item.tag !== tag || item.slot !== slot || item.erledigt) return item
      return { ...item, menge: applyRatioToMenge(item.menge, ratio) }
    })
    await onShoppingListChange(newList)
  }

  async function rejectProposal(id: string) {
    await onProposalsChange(proposals.filter(p => p.id !== id))
  }

  async function submitGerichtProposal(tag: string, slot: WochenSlot, name: string) {
    if (!name.trim()) return
    const existing = proposals.find(p => p.type === 'gericht' && p.tag === tag && p.slot === slot && p.vonChef === currentUser)
    if (existing) return
    await onProposalsChange([...proposals, {
      id: crypto.randomUUID(),
      type: 'gericht' as const,
      tag, slot,
      vonChef: currentUser,
      fuerChef: getWochenchef('cw'),
      newGericht: name.trim(),
      newEmoji: '🍽️',
      createdAt: new Date().toISOString(),
      weekStart: cwStart,
    }])
    setGerichtVorschlagKey(null)
    setGerichtVorschlagText('')
  }

  async function submitNwGerichtProposal(tag: string, slot: WochenSlot, name: string) {
    if (!name.trim()) return
    const nwFuerChef = getWochenchef('nw') || getOrgOrAdmin()
    const existing = proposals.find(p => p.type === 'gericht' && p.tag === tag && p.slot === slot && p.vonChef === currentUser && p.weekStart === nwStart)
    if (existing) return
    if (!nwFuerChef) { console.warn('[proposal] NW-Chef unbekannt – Proposal ignoriert'); return }
    await onProposalsChange([...proposals, {
      id: crypto.randomUUID(),
      type: 'gericht' as const,
      tag, slot,
      vonChef: currentUser,
      fuerChef: nwFuerChef,
      newGericht: name.trim(),
      newEmoji: '🍽️',
      createdAt: new Date().toISOString(),
      weekStart: nwStart,
    }])
    setNwGerichtVorschlagKey(null)
    setNwGerichtVorschlagText('')
  }

  async function acceptGerichtProposal(proposal: ChangeProposal) {
    const tag = proposal.tag
    const slot = proposal.slot!
    const newGericht = proposal.newGericht!
    const emoji = proposal.newEmoji ?? '🍽️'
    // NW-Gericht-Vorschlag
    if (proposal.weekStart === nwStart && onNextWeekDataChange) {
      const nwPlan = nextWeekData?.plan ?? []
      const oldNwEntry = nwPlan.find(e => e.tag === tag && e.slot === slot)
      if (!oldNwEntry) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
      const newNwPlan = nwPlan.map(e => e.tag === tag && e.slot === slot ? { ...e, gericht: newGericht, emoji, quelle: 'manuell' } : e)
      let updatedNwMeals = { ...(nextWeekData?.mealsData ?? {}) }
      delete updatedNwMeals[mealsKey(tag, slot)]
      await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
      await onNextWeekDataChange({ plan: newNwPlan, mealsData: updatedNwMeals }, nextWeekStart ?? getNextMondayIso())
      return
    }
    // CW-Gericht-Vorschlag
    const oldEntry = weekPlan.find(e => e.tag === tag && e.slot === slot)
    if (!oldEntry) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
    const newPlan = weekPlan.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: newGericht, emoji, quelle: 'manuell' } : e
    )
    let updatedMeals = { ...mealsData }
    delete updatedMeals[mealsKey(tag, slot)]
    if (oldEntry.gericht !== newGericht && !weekPlan.some(e => !(e.tag === tag && e.slot === slot) && e.gericht === oldEntry.gericht)) {
      delete updatedMeals[oldEntry.gericht]
    }
    const { list: listAfterRemove } = removeShoppingItemsForDish(shoppingList, tag, slot, oldEntry.gericht, false)
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const pc = getPersonCountForSlot(tag, slot, attendance, mbs)
    const allergenCheckMembers = mbs.filter(m => m.allergien?.length > 0).map(m => ({ name: m.name, allergien: m.allergien }))
    const rezept = await getRecipeForDish(newGericht, emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, pc, allergenCheckMembers, undefined, rezeptbuchEntries)
    if (rezept) {
      updatedMeals = { ...updatedMeals, [newGericht]: rezept, [mealsKey(tag, slot)]: { ...rezept, fuerGericht: newGericht } }
    }
    const newEntry = newPlan.find(e => e.tag === tag && e.slot === slot)!
    const newShoppingItems = rezept ? generateItemsForEntry(newEntry, { [newGericht]: rezept }) : []
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
    await onWeekPlanChange(newPlan, updatedMeals)
    await onShoppingListChange([...listAfterRemove, ...newShoppingItems])
  }

  async function rejectGerichtProposal(id: string, reason?: string) {
    if (!reason?.trim()) {
      await onProposalsChange(proposals.filter(p => p.id !== id))
    } else {
      await onProposalsChange(proposals.map(p => p.id === id ? { ...p, ablehnungsGrund: reason.trim() } : p))
    }
    setRejectReasonId(null)
    setRejectReasonText('')
  }

  async function acceptShoppingProposal(proposal: ChangeProposal) {
    if (!proposal.vorgeschlagene || !onShoppingPersonsChange) return
    await onShoppingPersonsChange({ ...shoppingPersons, [proposal.tag]: proposal.vorgeschlagene })
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
  }

  function renderWochenchefDecisions() {
    const isInvalidChef = !members.some(m => m.id === wochenchef)
    if (isInvalidChef) {
      return (
        <div style={{ marginBottom: 14, border: '1px solid #FECACA', borderRadius: 12, overflow: 'hidden' }}>
          <div style={{ background: '#FEF2F2', padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: '#991B1B' }}>⚠️ Kein gültiger Wochenchef{wochenchef ? ` (gespeichert: ${wochenchef})` : ''}</span>
          </div>
          {canEditSettings && (members.length > 0) && (
            <div style={{ padding: '10px 14px' }}>
              <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>Wochenchef für diese Woche festlegen:</div>
              <div style={{ display: 'flex', gap: 8 }}>
                {members.map(m => {
                  const cc = CFG[m.id] ?? Object.values(CFG)[0]
                  const hasAccount = memberStatuses.length === 0 || memberStatuses.find(s => s.kuerzel === m.id)?.isLinked === true
                  return (
                    <button key={m.id} onClick={() => void onWochenchefChange(m.id as Chef)} disabled={saving}
                      style={{ flex: 1, padding: '10px 4px', borderRadius: 10, textAlign: 'center', cursor: saving ? 'default' : 'pointer', border: `2px solid ${cc.c}`, background: cc.bg }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: cc.c }}>{m.name || m.id}</div>
                      {!hasAccount && <div style={{ fontSize: 9, color: '#aaa', marginTop: 1 }}>noch kein Konto</div>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )
    }
    const amICwChef = canEditWeek(currentUser, 'cw')
    const amINwChef = canEditWeek(currentUser, 'nw')
    const myActive = (p: ChangeProposal) => {
      if (p.weekStart && p.weekStart < cwStart) return false
      return p.fuerChef === currentUser || canEditSettings
    }
    const mySubmitted = (p: ChangeProposal) =>
      p.vonChef === currentUser && p.fuerChef !== currentUser && (!p.weekStart || p.weekStart >= cwStart)
    const isExpiredProposal = (p: ChangeProposal) =>
      !!(p.weekStart && p.weekStart < cwStart)
    const nachtragsAltWishes = amICwChef ? wishes.filter((w): w is Extract<Wish, { type: 'alternative' }> & { postConfirm: true } => !!(w.postConfirm && w.type === 'alternative')) : []
    const nachtragsErgWishes = amICwChef ? wishes.filter(w => w.postConfirm && w.type === 'ergaenzung') : []
    const chefProposals = proposals.filter(p => myActive(p) && (!p.type || p.type === 'chef'))
    const einkaufProposals = proposals.filter(p => myActive(p) && p.type === 'einkauf')
    const swapProposals = proposals.filter(p => myActive(p) && (p.type === 'tauschen' || p.type === 'nwtauschen'))
    const verschiebenProposals = proposals.filter(p => myActive(p) && p.type === 'verschieben')
    const entfernenProposals = proposals.filter(p => myActive(p) && p.type === 'entfernen')
    const gerichtProposals = proposals.filter(p => myActive(p) && p.type === 'gericht' && !p.ablehnungsGrund)
    const submittedProposals = proposals.filter(mySubmitted)
    const expiredProposals = proposals.filter(p => p.vonChef === currentUser && isExpiredProposal(p))
    const total = chefProposals.length + einkaufProposals.length + swapProposals.length + verschiebenProposals.length + entfernenProposals.length + gerichtProposals.length + nachtragsAltWishes.length + nachtragsErgWishes.length
    const showPreConfirm = amICwChef && !planConfirmed && weekPlan.length > 0
    if (total === 0 && !showPreConfirm && submittedProposals.length === 0 && expiredProposals.length === 0) return null
    void amINwChef
    return (
      <div style={{ marginBottom: 14, border: `1px solid ${total > 0 ? '#FCD34D' : '#B2DFCC'}`, borderRadius: 12, overflow: 'hidden' }}>
        {total > 0 && (
          <div style={{ background: '#FFFBEB', padding: '10px 14px 8px', borderBottom: '1px solid #FDE68A' }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: '#92400E' }}>📋 Offene Entscheidungen ({total})</span>
          </div>
        )}

        {/* Koch-Änderungsvorschläge */}
        {chefProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (einkaufProposals.length + nachtragsAltWishes.length + nachtragsErgWishes.length) > 0 ? '1px solid #FDE68A' : 'none', background: '#FFFBEB' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 8 }}>👨‍🍳 Koch-Änderungen ({chefProposals.length})</div>
            {chefProposals.map(p => {
              const slotLabel = p.slot === 'Mittag' ? '🌞' : '🌙'
              const currentEntry = weekPlan.find(e => e.tag === p.tag && e.slot === p.slot)
              const toChef = p.newChef ?? (p as unknown as Record<string, WeekPlanEntry>).entry?.chef
              if (!toChef) return null
              const fromChef = currentEntry?.chef
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, color: '#92400E', fontWeight: 700, marginBottom: 3 }}>{p.tag} · {slotLabel} {p.slot}</div>
                  <div style={{ fontSize: 12, color: '#111', marginBottom: 2 }}>
                    <span style={{ color: '#888' }}>{personNames[p.vonChef]} schlägt vor: Koch</span>
                    {fromChef && fromChef !== toChef && <span style={{ color: '#aaa' }}> {personNames[fromChef]} →</span>}
                    <span style={{ fontWeight: 700 }}> {personNames[toChef]}</span>
                  </div>
                  {currentEntry && <div style={{ fontSize: 10, color: '#bbb', marginBottom: 6 }}>{currentEntry.emoji} {currentEntry.gericht} bleibt unverändert</div>}
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button onClick={() => acceptProposal(p)} style={{ flex: 1, padding: '5px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>✅ Übernehmen</button>
                    <button onClick={() => rejectProposal(p.id)} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>✕ Ablehnen</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Einkaufsperson-Vorschläge */}
        {einkaufProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (nachtragsAltWishes.length + nachtragsErgWishes.length) > 0 ? '1px solid #FDE68A' : 'none', background: '#FFFBEB' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 8 }}>🛒 Einkaufsperson ({einkaufProposals.length})</div>
            {einkaufProposals.map(p => {
              const currentPerson = shoppingPersons[p.tag]
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, color: '#92400E', fontWeight: 700, marginBottom: 3 }}>🛒 {p.tag}</div>
                  <div style={{ fontSize: 12, color: '#111', marginBottom: 6 }}>
                    <span style={{ color: '#888' }}>{personNames[p.vonChef]} schlägt vor:</span>
                    {currentPerson && currentPerson !== p.vorgeschlagene && <span style={{ color: '#aaa' }}> {personNames[currentPerson]} →</span>}
                    <span style={{ fontWeight: 700 }}> {personNames[p.vorgeschlagene!]}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button onClick={() => acceptShoppingProposal(p)} style={{ flex: 1, padding: '5px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>✅ Übernehmen</button>
                    <button onClick={() => rejectProposal(p.id)} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>✕ Ablehnen</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Tausch-Vorschläge */}
        {swapProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (nachtragsAltWishes.length + nachtragsErgWishes.length) > 0 ? '1px solid #FDE68A' : 'none', background: '#FFFBEB' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 8 }}>↔ Tausch-Vorschläge ({swapProposals.length})</div>
            {swapProposals.map(p => {
              const isNwSwap = p.type === 'nwtauschen'
              const swapPlan = isNwSwap ? (nextWeekData?.plan ?? []) : weekPlan
              const e1 = swapPlan.find(e => e.tag === p.tag && e.slot === p.slot)
              const e2 = swapPlan.find(e => e.tag === p.nachTag && e.slot === p.nachSlot)
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, color: '#92400E', fontWeight: 700, marginBottom: 4 }}>
                    {isNwSwap && <span style={{ color: '#1E40AF' }}>[NW] </span>}{personNames[p.vonChef]} schlägt Tausch vor:
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                    <div style={{ flex: 1, fontSize: 11, color: '#333' }}>
                      <span style={{ color: '#888' }}>{p.tag} {p.slot === 'Mittag' ? '☀️' : '🌙'}</span>
                      <br /><span style={{ fontWeight: 600 }}>{e1 ? `${e1.emoji} ${e1.gericht}` : '—'}</span>
                    </div>
                    <span style={{ fontSize: 14 }}>↔</span>
                    <div style={{ flex: 1, fontSize: 11, color: '#333' }}>
                      <span style={{ color: '#888' }}>{p.nachTag} {p.nachSlot === 'Mittag' ? '☀️' : '🌙'}</span>
                      <br /><span style={{ fontWeight: 600 }}>{e2 ? `${e2.emoji} ${e2.gericht}` : '—'}</span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button onClick={() => isNwSwap ? void acceptNwSwapProposal(p) : acceptSwapProposal(p)} disabled={swapSaving || nwSwapSaving} style={{ flex: 1, padding: '5px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>✅ Übernehmen</button>
                    <button onClick={() => rejectProposal(p.id)} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>✕ Ablehnen</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Verschieben-Vorschläge */}
        {verschiebenProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (entfernenProposals.length + nachtragsAltWishes.length + nachtragsErgWishes.length) > 0 ? '1px solid #FDE68A' : 'none', background: '#FFFBEB' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 8 }}>→ Verschieben ({verschiebenProposals.length})</div>
            {verschiebenProposals.map(p => {
              const srcEntry = weekPlan.find(e => e.tag === p.tag && e.slot === p.slot)
              const dstEntry = p.dstNextWeek
                ? nextWeekData?.plan?.find(e => e.tag === p.dstTag && e.slot === p.dstSlot)
                : weekPlan.find(e => e.tag === p.dstTag && e.slot === p.dstSlot)
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, color: '#92400E', fontWeight: 700, marginBottom: 4 }}>
                    {personNames[p.vonChef]} schlägt Verschieben vor:
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, fontSize: 11 }}>
                    <div style={{ flex: 1 }}>
                      <span style={{ color: '#888' }}>{p.tag} {p.slot === 'Mittag' ? '☀️' : '🌙'}</span>
                      <br /><span style={{ fontWeight: 600 }}>{srcEntry ? `${srcEntry.emoji} ${srcEntry.gericht}` : '—'}</span>
                    </div>
                    <span style={{ fontSize: 14 }}>→</span>
                    <div style={{ flex: 1 }}>
                      <span style={{ color: '#888' }}>{p.dstNextWeek ? 'NW ' : ''}{p.dstTag} {p.dstSlot === 'Mittag' ? '☀️' : '🌙'}</span>
                      <br /><span style={{ color: dstEntry ? '#DC2626' : '#bbb' }}>{dstEntry ? `⚠️ ersetzt ${dstEntry.emoji} ${dstEntry.gericht}` : '— leer'}</span>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button onClick={() => void acceptMoveProposal(p)} disabled={moveSaving} style={{ flex: 1, padding: '5px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>✅ Übernehmen</button>
                    <button onClick={() => rejectProposal(p.id)} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>✕ Ablehnen</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Entfernen-Vorschläge */}
        {entfernenProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (gerichtProposals.length + nachtragsAltWishes.length + nachtragsErgWishes.length) > 0 ? '1px solid #FDE68A' : 'none', background: '#FFFBEB' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 8 }}>🗑 Entfernen ({entfernenProposals.length})</div>
            {entfernenProposals.map(p => {
              const isNwEntf = p.weekStart === nwStart
              const entfPlan = isNwEntf ? (nextWeekData?.plan ?? []) : weekPlan
              const entry = entfPlan.find(e => e.tag === p.tag && e.slot === p.slot)
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, color: '#92400E', fontWeight: 700, marginBottom: 3 }}>{isNwEntf && <span style={{ color: '#1E40AF' }}>[NW] </span>}{p.tag} · {p.slot === 'Mittag' ? '☀️' : '🌙'} {p.slot}</div>
                  <div style={{ fontSize: 12, color: '#111', marginBottom: 6 }}>
                    <span style={{ color: '#888' }}>{personNames[p.vonChef]} schlägt vor: Gericht entfernen</span>
                    <br /><span style={{ fontWeight: 600 }}>{entry ? `${entry.emoji} ${entry.gericht}` : '(nicht mehr vorhanden)'}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button onClick={() => void acceptRemoveProposal(p)} style={{ flex: 1, padding: '5px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>🗑 Entfernen</button>
                    <button onClick={() => rejectProposal(p.id)} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>✕ Ablehnen</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Gericht-Änderungsvorschläge */}
        {gerichtProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (nachtragsAltWishes.length + nachtragsErgWishes.length) > 0 ? '1px solid #FDE68A' : 'none', background: '#FFFBEB' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 8 }}>✏️ Gericht-Änderungen ({gerichtProposals.length})</div>
            {gerichtProposals.map(p => {
              const isNwGericht = p.weekStart === nwStart
              const gerichtPlan = isNwGericht ? (nextWeekData?.plan ?? []) : weekPlan
              const currentEntry = gerichtPlan.find(e => e.tag === p.tag && e.slot === p.slot)
              const isRejectOpen = rejectReasonId === p.id
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 10, color: '#92400E', fontWeight: 700, marginBottom: 3 }}>{isNwGericht && <span style={{ color: '#1E40AF' }}>[NW] </span>}{p.tag} · {p.slot === 'Mittag' ? '☀️' : '🌙'} {p.slot}</div>
                  <div style={{ fontSize: 12, color: '#111', marginBottom: 6 }}>
                    <span style={{ color: '#888' }}>{personNames[p.vonChef]} schlägt vor:</span>
                    {currentEntry && <span style={{ color: '#aaa' }}> {currentEntry.emoji} {currentEntry.gericht} →</span>}
                    <span style={{ fontWeight: 700 }}> 🍽️ {p.newGericht}</span>
                  </div>
                  {!isRejectOpen ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button onClick={() => void acceptGerichtProposal(p)} style={{ flex: 1, padding: '5px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>✅ Übernehmen</button>
                      <button onClick={() => { setRejectReasonId(p.id); setRejectReasonText('') }} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>✕ Ablehnen</button>
                    </div>
                  ) : (
                    <div>
                      <input
                        value={rejectReasonText}
                        onChange={ev => setRejectReasonText(ev.target.value)}
                        placeholder="Kurze Begründung (optional) …"
                        style={{ width: '100%', marginBottom: 6, border: '1px solid #e5e7eb', borderRadius: 6, padding: '4px 8px', fontSize: 11, outline: 'none', boxSizing: 'border-box' as const }}
                      />
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button onClick={() => void rejectGerichtProposal(p.id, rejectReasonText)} style={{ flex: 1, padding: '5px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>✕ Ablehnen</button>
                        <button onClick={() => setRejectReasonId(null)} style={{ padding: '5px 10px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 11, cursor: 'pointer', color: '#888' }}>Abbrechen</button>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* Nachträgliche Alternativen (Gerichtswünsche) */}
        {nachtragsAltWishes.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: nachtragsErgWishes.length > 0 ? '1px solid #BFDBFE' : 'none', background: '#EFF6FF' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#1E40AF', marginBottom: 4 }}>🔄 Alternative Gerichte ({nachtragsAltWishes.length})</div>
            <div style={{ fontSize: 11, color: '#555', marginBottom: 8 }}>Ankreuzen was du übernehmen möchtest:</div>
            {nachtragsAltWishes.map(w => {
              const checked = nachtragsAltIds.includes(w.id)
              const c = CFG[w.person] ?? Object.values(CFG)[0]
              const original = weekPlan.find(e => e.tag === w.tag && e.slot === w.slot)
              return (
                <div key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <button onClick={() => setNachtragsAltIds(prev => prev.includes(w.id) ? prev.filter(id => id !== w.id) : [...prev, w.id])}
                    style={{ width: 18, height: 18, borderRadius: 4, flexShrink: 0, cursor: 'pointer', border: `1px solid ${checked ? '#1D9E75' : '#ddd'}`, background: checked ? '#1D9E75' : 'white', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {checked && <span style={{ color: 'white', fontSize: 11, lineHeight: 1, fontWeight: 700 }}>✓</span>}
                  </button>
                  <span style={{ fontSize: 12, flex: 1 }}>
                    <span style={{ color: '#888', marginRight: 4 }}>{w.tag.slice(0, 2)} {w.slot === 'Mittag' ? '🌞' : '🌙'}</span>
                    <span style={{ fontWeight: 600 }}>{w.emoji} {w.dishName}</span>
                    {original && <span style={{ color: '#aaa' }}> statt {original.emoji} {original.gericht}</span>}
                  </span>
                  <span style={{ fontSize: 10, fontWeight: 700, background: c.bg, color: c.c, padding: '1px 7px', borderRadius: 6 }}>{personNames[w.person]}</span>
                </div>
              )
            })}
            <button className="btn primary" onClick={confirmNachtragsAlternativen} disabled={saving}
              style={{ background: '#1D9E75', fontSize: 12, marginTop: 6 }}>
              {saving ? '⏳…' : '✅ Entscheidung übernehmen'}
            </button>
            <div style={{ fontSize: 10, color: '#888', marginTop: 4 }}>Nicht angekreuzte Alternativen werden verworfen.</div>
          </div>
        )}

        {/* Nachtrags-Ergänzungen (Zutaten) */}
        {nachtragsErgWishes.length > 0 && (
          <div style={{ padding: '10px 14px', background: '#FFFBEB', borderBottom: showPreConfirm ? '1px solid #B2DFCC' : 'none' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#92400E', marginBottom: 4 }}>📬 Zutat-Ergänzungen ({nachtragsErgWishes.length})</div>
            <div style={{ fontSize: 11, color: '#555', marginBottom: 8 }}>Ankreuzen, was auf die Einkaufsliste soll:</div>
            {nachtragsErgWishes.map(w => {
              const checked = nachtragsIds.includes(w.id)
              const c = CFG[w.person] ?? Object.values(CFG)[0]
              return (
                <div key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <button onClick={() => setNachtragsIds(prev => prev.includes(w.id) ? prev.filter(id => id !== w.id) : [...prev, w.id])}
                    style={{ width: 18, height: 18, borderRadius: 4, flexShrink: 0, cursor: 'pointer', border: `1px solid ${checked ? '#1D9E75' : '#ddd'}`, background: checked ? '#1D9E75' : 'white', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {checked && <span style={{ color: 'white', fontSize: 11, lineHeight: 1, fontWeight: 700 }}>✓</span>}
                  </button>
                  <span style={{ fontSize: 12, flex: 1, color: '#555', fontStyle: 'italic' }}>„{w.type === 'ergaenzung' ? w.text : ''}"</span>
                  <span style={{ fontSize: 10, color: '#888' }}>{w.tag.slice(0, 2)} {w.slot === 'Mittag' ? '🌞' : '🌙'}</span>
                  <span style={{ fontSize: 10, fontWeight: 700, background: c.bg, color: c.c, padding: '1px 7px', borderRadius: 6 }}>{personNames[w.person]}</span>
                </div>
              )
            })}
            <button className="btn primary" onClick={confirmNachtraege} disabled={saving || nachtragsIds.length === 0}
              style={{ background: '#1D9E75', fontSize: 12, marginTop: 6, opacity: nachtragsIds.length === 0 ? 0.4 : 1 }}>
              {saving ? '⏳…' : `🛒 ${nachtragsIds.length} Ergänzung(en) zur Einkaufsliste`}
            </button>
          </div>
        )}

        {/* Meine eingereichten Vorschläge (wartet auf Entscheidung) */}
        {submittedProposals.length > 0 && (
          <div style={{ padding: '10px 14px', borderBottom: (showPreConfirm || expiredProposals.length > 0) ? '1px solid #e5e7eb' : 'none', background: '#F8FAFC' }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: '#555', marginBottom: 8 }}>⏳ Meine Vorschläge ({submittedProposals.length})</div>
            {submittedProposals.map(p => {
              const typeLabel = p.type === 'nwtauschen' || p.type === 'tauschen' ? 'Tausch' : p.type === 'verschieben' ? 'Verschieben' : p.type === 'entfernen' ? 'Entfernen' : p.type === 'gericht' ? 'Gericht ändern' : p.type === 'chef' ? 'Koch' : 'Vorschlag'
              const weekLabel = p.weekStart === nwStart ? ' (NW)' : ''
              return (
                <div key={p.id} style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 8, padding: '8px 10px', marginBottom: 6 }}>
                  <div style={{ fontSize: 11, color: '#555' }}>
                    <span style={{ fontWeight: 600 }}>{typeLabel}{weekLabel}</span>
                    {p.tag && <span style={{ color: '#888' }}> · {p.tag}{p.slot ? ` ${p.slot === 'Mittag' ? '☀️' : '🌙'}` : ''}</span>}
                    {p.newGericht && <span style={{ fontWeight: 600 }}> → {p.newGericht}</span>}
                  </div>
                  <div style={{ fontSize: 10, color: '#aaa', marginTop: 2 }}>wartet auf {personNames[p.fuerChef!] || p.fuerChef}</div>
                </div>
              )
            })}
          </div>
        )}

        {/* Abgelaufene Vorschläge (nur Hinweis) */}
        {expiredProposals.length > 0 && (
          <div style={{ padding: '8px 14px', borderBottom: showPreConfirm ? '1px solid #e5e7eb' : 'none', background: '#F8FAFC' }}>
            <div style={{ fontSize: 10, color: '#aaa' }}>⚠️ {expiredProposals.length} Vorschlag/Vorschläge aus vergangenen Wochen abgelaufen</div>
          </div>
        )}

        {/* Pre-confirm: Wochenchef bestätigt den angenommenen Wochenplan */}
        {showPreConfirm && (
          <div style={{ padding: '12px 14px', background: '#F0FAF5' }}>
            <div style={{ fontSize: 12, color: '#0F6E56', fontWeight: 600, marginBottom: 6 }}>
              Wochenplan als Wochenchef bestätigen
            </div>
            {(() => {
              const altCount = Object.keys(chefAltSelection).filter(k => chefAltSelection[k] !== 'original').length
              const ergCount = chefErgaenzungIds.length
              if (altCount === 0 && ergCount === 0) return null
              return (
                <div style={{ fontSize: 11, color: '#555', marginBottom: 10 }}>
                  {altCount} Alternative(n) übernommen · {ergCount} Ergänzung(en) auf Einkaufsliste
                </div>
              )
            })()}
            <button
              className="btn primary"
              onClick={confirmAsChef}
              disabled={saving}
              style={{ background: '#1D9E75', fontSize: 13 }}
            >
              {saving ? '⏳ Speichern…' : `✅ Wochenplan bestätigen (${personNames[wochenchef] || wochenchef})`}
            </button>
          </div>
        )}
      </div>
    )
  }

  const [dayLoading, setDayLoading] = useState<string | null>(null)
  const [slotLoading, setSlotLoading] = useState<string | null>(null)
  const [pendingDay, setPendingDay] = useState<{ tag: string; entries: WeekPlanEntry[] } | null>(null)
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null)

  function changePendingDayChef(slot: WochenSlot, chef: Chef) {
    setPendingDay(prev => prev ? { ...prev, entries: prev.entries.map(e => e.slot === slot ? { ...e, chef } : e) } : null)
    setChefPickerKey(null)
  }

  async function confirmPendingDay() {
    if (!pendingDay) return
    setSaving(true)
    const newPlan = [...weekPlan.filter(e => e.tag !== pendingDay.tag), ...pendingDay.entries]
    const baseData = { ...mealsData }
    for (const e of pendingDay.entries) delete baseData[mealsKey(e.tag, e.slot)]
    await onWeekPlanChange(newPlan, migrateMealsDataAddSlotKeys(newPlan, { ...baseData, ...pendingDayMeals }))
    await onPlanConfirm?.(pendingDay.entries)
    if (pendingDay.tag === today && !skipNextShopWarnRef.current) {
      for (const sl of ['Mittag', 'Abend'] as WochenSlot[]) {
        const pe = pendingDay.entries.find(en => en.slot === sl)
        const oe = weekPlan.find(en => en.tag === today && en.slot === sl)
        if (pe && (!oe || oe.gericht !== pe.gericht)) { setShopWarningKey(`${today}-${sl}`); break }
      }
    }
    skipNextShopWarnRef.current = false
    setPendingDay(null)
    setPendingDayMeals({})
    setSaving(false)
  }

  function applyManualDish(tag: string, slot: WochenSlot, name: string, typ?: 'leicht' | 'normal') {
    if (!name.trim()) return
    const bookEntry = rezeptbuchEntries.length ? findInRezeptbuch(name.trim(), rezeptbuchEntries) : undefined
    if (bookEntry) {
      const bookRezept: Rezept = { ...bookEntry.rezept, quelle: 'rezeptbuch' }
      const bookName = bookEntry.rezept.name
      setPendingBookConfirm({
        bookEntry,
        onConfirmWithBook: () => {
          setPendingPlan(prev => prev.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: bookName, emoji: bookEntry.rezept.emoji ?? '🍽', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
          ))
          void onWeekPlanChange(weekPlan, { ...mealsData, [bookName]: bookRezept, [mealsKey(tag, slot)]: { ...bookRezept, fuerGericht: bookName } }).catch(() => {})
          setPendingBookConfirm(null); closeMealPanel()
        },
        onConfirmWithRemy: () => {
          setPendingPlan(prev => prev.map(e =>
            e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
          ))
          setPendingBookConfirm(null); closeMealPanel()
        },
      })
      return
    }
    setPendingPlan(prev => prev.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name.trim(), emoji: '🍽', ...(typ ? { mahlzeitTyp: typ } : {}) } : e
    ))
    closeMealPanel()
  }

  function applyPlanEigen(tag: string, slot: WochenSlot, personId: string, text: string) {
    const e = pendingPlan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    setPendingPlan(prev => prev.map(p => p.tag === tag && p.slot === slot
      ? { ...p, eigenesEssen: { ...eigenNorm, [personId]: text } } : p))
    setMealEigenPerson(null); closeMealPanel()
  }

  function clearPlanEigen(tag: string, slot: WochenSlot, personId: string) {
    const e = pendingPlan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    const next = { ...eigenNorm }; delete next[personId]
    setPendingPlan(prev => prev.map(p => p.tag === tag && p.slot === slot
      ? { ...p, eigenesEssen: Object.keys(next).length ? next : undefined } : p))
  }

  function applyNwPendingEigen(tag: string, slot: WochenSlot, personId: string, text: string) {
    if (!nwPendingPlan) return
    const e = nwPendingPlan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    setNwPendingPlan(prev => prev ? prev.map(p => p.tag === tag && p.slot === slot
      ? { ...p, eigenesEssen: { ...eigenNorm, [personId]: text } } : p) : null)
    setNwMealEigenPerson(null); setNwGerichtEditKey(null); setNwMealSubMode(null); setNwManualDish('')
  }

  function clearNwPendingEigen(tag: string, slot: WochenSlot, personId: string) {
    if (!nwPendingPlan) return
    const e = nwPendingPlan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    const next = { ...eigenNorm }; delete next[personId]
    setNwPendingPlan(prev => prev ? prev.map(p => p.tag === tag && p.slot === slot
      ? { ...p, eigenesEssen: Object.keys(next).length ? next : undefined } : p) : null)
  }

  function adjustPersonSlotChange(params: {
    list: import('../lib/state').ShoppingItem[]
    tag: string; slot: WochenSlot; personName: string
    oldEff: number; newEff: number; removing: boolean
    rezept?: import('../lib/state').Rezept | null; gericht?: string
  }): { list: import('../lib/state').ShoppingItem[]; changed: boolean } {
    const { list, tag, slot, personName, oldEff, newEff, removing, rezept, gericht } = params
    if (oldEff === newEff) return { list, changed: false }
    const fuerNamesFromRecipe = rezept
      ? new Set(rezept.zutaten.filter(z => z.fuer === personName).map(z => z.name.toLowerCase()))
      : new Set<string>()
    let result = list; let changed = false
    if (removing) {
      const fuerItemsToRemove = result.filter(i =>
        i.tag === tag && i.slot === slot && !i.erledigt &&
        (i.fuer === personName || (fuerNamesFromRecipe.size > 0 && fuerNamesFromRecipe.has(i.name.toLowerCase())))
      )
      if (fuerItemsToRemove.length > 0) {
        const removeIds = new Set(fuerItemsToRemove.map(i => i.id))
        result = result.filter(i => !removeIds.has(i.id)); changed = true
      }
      const allergenPairedBases = new Set([
        ...fuerItemsToRemove.map(i => getAllergenBaseName(i.name).toLowerCase()),
        ...Array.from(fuerNamesFromRecipe).map(n => getAllergenBaseName(n).toLowerCase()),
      ])
      const ratio = newEff / oldEff
      if (ratio !== 1) {
        result = result.map(i => {
          if (i.tag !== tag || i.slot !== slot || i.erledigt || i.fuer) return i
          if (allergenPairedBases.has(getAllergenBaseName(i.name).toLowerCase())) return i
          return { ...i, menge: applyRatioToMenge(i.menge, ratio) }
        }); changed = true
      }
    } else {
      const allergenPairedBases = new Set<string>()
      if (rezept) {
        for (const z of rezept.zutaten.filter(z => z.fuer === personName)) {
          allergenPairedBases.add(getAllergenBaseName(z.name).toLowerCase())
          const alreadyInList = result.some(x =>
            x.tag === tag && x.slot === slot && !x.erledigt &&
            x.name.toLowerCase() === z.name.toLowerCase() &&
            (x.fuer === personName || fuerNamesFromRecipe.has(x.name.toLowerCase()))
          )
          if (!alreadyInList) {
            result = [...result, { id: crypto.randomUUID(), name: z.name, menge: z.menge,
              kategorie: z.typ || 'Sonstiges', erledigt: false, tag, slot, fuer: personName,
              ...(gericht ? { gericht } : {}) }]
            changed = true
          }
        }
      }
      const ratio = newEff / oldEff
      if (ratio !== 1) {
        result = result.map(i => {
          if (i.tag !== tag || i.slot !== slot || i.erledigt || i.fuer) return i
          if (allergenPairedBases.has(getAllergenBaseName(i.name).toLowerCase())) return i
          return { ...i, menge: applyRatioToMenge(i.menge, ratio) }
        }); changed = true
      }
    }
    return { list: result, changed }
  }

  function buildEigenesEssenName(personId: string, text: string): string {
    if (!text.trim()) return text
    const member = (members.length ? members : DEFAULT_MEMBERS).find(m => m.id === personId)
    const allergien = member?.allergien ?? []
    if (!allergien.length) return text
    const textLower = text.toLowerCase()
    const missing = allergien.filter(a => !textLower.includes(a.toLowerCase()))
    if (!missing.length) return text
    return `${text} – ${missing.join(', ')}`
  }

  function applyNwEigen(tag: string, slot: WochenSlot, personId: string, text: string) {
    if (!onNextWeekDataChange || !nextWeekData?.plan) return
    const e = nextWeekData.plan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const newPlan = nextWeekData.plan.map(p => p.tag === tag && p.slot === slot
      ? { ...p, eigenesEssen: { ...eigenNorm, [personId]: text } } : p)
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const nwAtt = nextWeekData?.attendance ?? []
    const total = Math.max(1, getPersonCountForSlot(tag, slot, nwAtt, mbs))
    const oldExcl = Object.keys({ ...eigenNorm, ...(e.resteEsser ?? {}) }).length
    const newExcl = Object.keys({ ...eigenNorm, [personId]: text, ...(e.resteEsser ?? {}) }).length
    const oldEff = Math.max(1, total - oldExcl); const newEff = Math.max(1, total - newExcl)
    const personName = personNames[personId] ?? personId
    const rezept = getMeal(nextWeekData.mealsData ?? {}, tag, slot, e.gericht)

    console.info('[nwEigen] apply', tag, slot, e.gericht ?? '-', {
      total, oldExcl, newExcl, personName,
      listLength: (nextWeekData.shoppingList ?? []).length,
      fuerItems: (nextWeekData.shoppingList ?? []).filter(i => i.tag === tag && i.slot === slot && i.fuer === personName && !i.erledigt).length,
      fuerByRecipe: rezept ? rezept.zutaten.filter(z => z.fuer === personName).length : 0,
    }, new Date().toISOString())

    let nwList = nextWeekData.shoppingList ?? []
    let nwListChanged = false
    const { list: adjusted, changed: adjChanged } = adjustPersonSlotChange(
      { list: nwList, tag, slot, personName, oldEff, newEff, removing: true, rezept, gericht: e.gericht }
    )
    if (adjChanged) { nwList = adjusted; nwListChanged = true }
    if (text) {
      nwList = [...nwList, { id: crypto.randomUUID(), name: buildEigenesEssenName(personId, text), menge: '1',
        kategorie: 'Sonstiges', erledigt: false, tag, slot, fuer: personName, eigenesEssen: true }]
      nwListChanged = true
    }
    console.info('[nwEigen] after adjust:', {
      newListLength: nwList.length,
      fuerItemsAfter: nwList.filter(i => i.tag === tag && i.slot === slot && i.fuer === personName && !i.erledigt).length,
      nwListChanged,
    })
    const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: nextWeekData.mealsData ?? {} }
    if (nwListChanged) toSave.shoppingList = nwList
    console.info('[nwEigen] saving:', { hasShoppingList: !!toSave.shoppingList, len: toSave.shoppingList?.length })
    void onNextWeekDataChange(toSave, nextMonday)
    setNwMealEigenPerson(null); setNwGerichtEditKey(null); setNwMealSubMode(null); setNwManualDish('')
  }

  function clearNwEigen(tag: string, slot: WochenSlot, personId: string) {
    if (!onNextWeekDataChange || !nextWeekData?.plan) return
    const e = nextWeekData.plan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    const next = { ...eigenNorm }; delete next[personId]
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const newPlan = nextWeekData.plan.map(p => p.tag === tag && p.slot === slot
      ? { ...p, eigenesEssen: Object.keys(next).length ? next : undefined } : p)
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const nwAtt = nextWeekData?.attendance ?? []
    const total = Math.max(1, getPersonCountForSlot(tag, slot, nwAtt, mbs))
    const oldExcl = Object.keys({ ...eigenNorm, ...(e.resteEsser ?? {}) }).length
    const newExcl = Object.keys({ ...next, ...(e.resteEsser ?? {}) }).length
    const oldEff = Math.max(1, total - oldExcl); const newEff = Math.max(1, total - newExcl)
    const personName = personNames[personId] ?? personId
    const rezept = getMeal(nextWeekData.mealsData ?? {}, tag, slot, e.gericht)
    let nwList = nextWeekData.shoppingList ?? []
    let nwListChanged = false
    const before = nwList.length
    nwList = nwList.filter(i => !(i.eigenesEssen === true && i.fuer === personName && i.tag === tag && i.slot === slot && !i.erledigt))
    if (nwList.length !== before) nwListChanged = true
    const { list: adjusted, changed: adjChanged } = adjustPersonSlotChange(
      { list: nwList, tag, slot, personName, oldEff, newEff, removing: false, rezept, gericht: e.gericht }
    )
    if (adjChanged) { nwList = adjusted; nwListChanged = true }
    const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: nextWeekData.mealsData ?? {} }
    if (nwListChanged) toSave.shoppingList = nwList
    void onNextWeekDataChange(toSave, nextMonday)
  }

  async function applyActiveEigen(tag: string, slot: WochenSlot, personId: string, text: string) {
    const e = weekPlan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    const newEigen = { ...eigenNorm, [personId]: text }
    await updateWeekEntry(tag, slot, { eigenesEssen: newEigen })
    if (!shopDone) {
      const mbs = members.length ? members : DEFAULT_MEMBERS
      const total = Math.max(1, getPersonCountForSlot(tag, slot, attendance, mbs))
      const oldExcl = Object.keys({ ...eigenNorm, ...(e.resteEsser ?? {}) }).length
      const newExcl = Object.keys({ ...newEigen, ...(e.resteEsser ?? {}) }).length
      const oldEff = Math.max(1, total - oldExcl); const newEff = Math.max(1, total - newExcl)
      const personName = personNames[personId] ?? personId
      const rezept = getMeal(mealsData, tag, slot, e.gericht)
      let sl = shoppingList
      const { list: adjusted, changed } = adjustPersonSlotChange(
        { list: sl, tag, slot, personName, oldEff, newEff, removing: true, rezept, gericht: e.gericht }
      )
      if (changed) sl = adjusted
      if (text) {
        sl = [...sl, { id: crypto.randomUUID(), name: buildEigenesEssenName(personId, text), menge: '1',
          kategorie: 'Sonstiges', erledigt: false, tag, slot, fuer: personName, eigenesEssen: true }]
      }
      if (sl !== shoppingList) await onShoppingListChange(sl)
    }
    setMealEigenPerson(null); closeMealPanel()
  }

  async function clearActiveEigen(tag: string, slot: WochenSlot, personId: string) {
    const e = weekPlan.find(e => e.tag === tag && e.slot === slot)
    if (!e) return
    const eigenNorm = normalizeEigenesEssen(e.eigenesEssen)
    const next = { ...eigenNorm }; delete next[personId]
    await updateWeekEntry(tag, slot, { eigenesEssen: Object.keys(next).length ? next : undefined })
    if (!shopDone) {
      const mbs = members.length ? members : DEFAULT_MEMBERS
      const total = Math.max(1, getPersonCountForSlot(tag, slot, attendance, mbs))
      const oldExcl = Object.keys({ ...eigenNorm, ...(e.resteEsser ?? {}) }).length
      const newExcl = Object.keys({ ...next, ...(e.resteEsser ?? {}) }).length
      const oldEff = Math.max(1, total - oldExcl); const newEff = Math.max(1, total - newExcl)
      const personName = personNames[personId] ?? personId
      const rezept = getMeal(mealsData, tag, slot, e.gericht)
      let sl = shoppingList
      sl = sl.filter(i => !(i.eigenesEssen === true && i.fuer === personName && i.tag === tag && i.slot === slot && !i.erledigt))
      const { list: adjusted, changed } = adjustPersonSlotChange(
        { list: sl, tag, slot, personName, oldEff, newEff, removing: false, rezept, gericht: e.gericht }
      )
      if (changed) sl = adjusted
      if (sl !== shoppingList) await onShoppingListChange(sl)
    }
  }

  function applyStockItem(tag: string, slot: WochenSlot, name: string, emoji: string) {
    setPendingPlan(prev => prev.map(e =>
      e.tag === tag && e.slot === slot ? { ...e, gericht: name, emoji } : e
    ))
    closeMealPanel()
  }

  function handlePendingSwapStart(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (pendingSwapSource?.tag === tag && pendingSwapSource.slot === slot) { setPendingSwapSource(null); return }
    setPendingSwapSource({ tag, slot, entry })
    closeMealPanel()
  }
  function handlePendingSwapCancel() { setPendingSwapSource(null) }
  function swapPendingSlots(t2: string, s2: WochenSlot) {
    if (!pendingSwapSource) return
    const { tag: t1, slot: s1 } = pendingSwapSource
    setPendingPlan(prev => {
      const e1 = prev.find(e => e.tag === t1 && e.slot === s1)
      const e2 = prev.find(e => e.tag === t2 && e.slot === s2)
      if (!e1 || !e2) return prev
      return prev.map(e => {
        if (e.tag === t1 && e.slot === s1) return { ...e2, tag: t1, slot: s1 }
        if (e.tag === t2 && e.slot === s2) return { ...e1, tag: t2, slot: s2 }
        return e
      })
    })
    setPendingSwapSource(null)
  }

  function handleNwPendingSwapStart(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (nwPendingSwapSource?.tag === tag && nwPendingSwapSource.slot === slot) { setNwPendingSwapSource(null); return }
    setNwPendingSwapSource({ tag, slot, entry })
    setNwGerichtEditKey(null)
    setNwMealSubMode(null)
  }
  function handleNwPendingSwapCancel() { setNwPendingSwapSource(null) }
  function swapNwPendingSlots(t2: string, s2: WochenSlot) {
    if (!nwPendingSwapSource || !nwPendingPlan) return
    const { tag: t1, slot: s1 } = nwPendingSwapSource
    setNwPendingPlan(prev => {
      if (!prev) return prev
      const e1 = prev.find(e => e.tag === t1 && e.slot === s1)
      const e2 = prev.find(e => e.tag === t2 && e.slot === s2)
      if (!e1 || !e2) return prev
      return prev.map(e => {
        if (e.tag === t1 && e.slot === s1) return { ...e2, tag: t1, slot: s1 }
        if (e.tag === t2 && e.slot === s2) return { ...e1, tag: t2, slot: s2 }
        return e
      })
    })
    setNwPendingSwapSource(null)
  }

  async function replanPendingSlot(tag: string, slot: 'Mittag' | 'Abend', forceTyp?: 'leicht' | 'normal') {
    closeMealPanel()
    const key = `${tag}-${slot}`
    setSlotLoading(key)
    const forceKonfig = forceTyp ? {
      ...(defaultMealConfig ?? {}),
      [tag]: { ...((defaultMealConfig ?? {})[tag] ?? { mittag: 'normal', abend: 'normal' }), [slot === 'Mittag' ? 'mittag' : 'abend']: forceTyp },
    } : defaultMealConfig
    try {
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: slot === 'Abend' ? [...new Set([...effectiveMtl, tag])] : effectiveMtl.filter(t => t !== tag),
        planWE: effectivePlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: pendingPlan.filter(e => !(e.tag === tag && e.slot === slot)),
        neuTage: [tag],
        wishes: wishes.filter(w => w.tag === tag && w.slot === slot),
        familyPrompt,
        memberIds,
        gaesteProTag: gaesteProTag.filter(g => g.tag === tag).length > 0 ? gaesteProTag.filter(g => g.tag === tag) : undefined,
        mahlzeitenKonfig: forceKonfig,
        ernährungsHinweis,
      })
      const newEntry = result.find(e => e.tag === tag && e.slot === slot)
      if (newEntry) {
        setPendingPlan(prev => prev.map(e => e.tag === tag && e.slot === slot ? newEntry : e))
        setPendingPlanMeals(prev => ({ ...prev, ...newMeals }))
      }
    } catch {
      // silently fail
    }
    setSlotLoading(null)
  }

  async function replanPendingDay(tag: string) {
    closeMealPanel()
    setDayLoading(tag)
    try {
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: effectiveMtl,
        planWE: effectivePlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: pendingPlan.filter(e => e.tag !== tag),
        neuTage: [tag],
        wishes: wishes.filter(w => w.tag === tag),
        familyPrompt,
        memberIds,
        gaesteProTag: gaesteProTag.filter(g => g.tag === tag).length > 0 ? gaesteProTag.filter(g => g.tag === tag) : undefined,
        mahlzeitenKonfig: defaultMealConfig,
        ernährungsHinweis,
      })
      setPendingPlan(prev => [...prev.filter(e => e.tag !== tag), ...result.filter(e => e.tag === tag)])
      setPendingPlanMeals(prev => ({ ...prev, ...newMeals }))
    } catch {
      // silently fail
    }
    setDayLoading(null)
  }

  async function replanDay(tag: string) {
    closeWishForm()
    setChefPickerKey(null)
    setEditMealKey(null)
    setPendingDay(null)
    setDayLoading(tag)
    try {
      const { plan: result, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: effectiveMtl,
        planWE: effectivePlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: weekPlan.filter(e => e.tag !== tag),
        neuTage: [tag],
        wishes: wishes.filter(w => w.tag === tag),
        familyPrompt,
        memberIds,
        gaesteProTag: gaesteProTag.filter(g => g.tag === tag).length > 0 ? gaesteProTag.filter(g => g.tag === tag) : undefined,
        mahlzeitenKonfig: defaultMealConfig,
        ernährungsHinweis,
      })
      setPendingDay({ tag, entries: result.filter(e => e.tag === tag) })
      setPendingDayMeals(newMeals)
    } catch {
      // silently fail — Nutzer kann nochmal tippen
    }
    setDayLoading(null)
  }

  const today = todayGerman()
  const weekMonday = weekStart || getMondayIso()
  const allChefIds = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
  // Derive mittagsloseTage from attendance (days where no one is present at Mittag)
  const derivedMittagsloseTage = WOCHENTAGE.filter(tag => {
    const day = attendance.find(a => a.tag === tag)
    const anwesend = day?.mittagAnwesend ?? allChefIds
    return anwesend.length === 0
  })
  const effectiveMtl = derivedMittagsloseTage.length > 0 ? derivedMittagsloseTage : mittagsloseTage
  const effectivePlanWE = defaultPlanWE || planWE
  const activeDays = effectivePlanWE ? WOCHENTAGE : WOCHENTAGE.slice(0, 5)
  const plannedDays = WOCHENTAGE.filter(t => weekPlan.some(e => e.tag === t))
  const todayWocheIdx = WOCHENTAGE.indexOf(today)
  const tomorrow: string | null = todayWocheIdx + 1 < WOCHENTAGE.length ? WOCHENTAGE[todayWocheIdx + 1] : null
  const tomorrowNW: string | null = today === 'Sonntag' ? 'Montag' : null
  const pastPlannedDays = plannedDays.filter(t => WOCHENTAGE.indexOf(t) < todayWocheIdx)
  const futureActiveDays = activeDays.filter(t => WOCHENTAGE.indexOf(t) >= todayWocheIdx)
  const todayIdx = activeDays.indexOf(today)
  const nextDays = activeDays.slice(todayIdx + 1, todayIdx + 3)

  function slotAnwesendLabel(tag: string, slot: WochenSlot): string {
    const anw = getSlotAnwesend(tag, slot)
    if (anw.length === allChefIds.length) return 'Alle'
    if (anw.length === 0) return 'Niemand'
    return anw.map(c => personNames[c] ?? c).join(', ')
  }

  function hasPendingChefProposal(tag: string, slot: WochenSlot): boolean {
    return !canEditWeek(currentUser, 'cw') &&
      proposals.some(p => p.vonChef === currentUser && p.tag === tag && p.slot === slot)
  }

  function hasPendingSwapProposal(tag: string, slot: WochenSlot): boolean {
    if (canEditWeek(currentUser, 'cw')) return false
    return proposals.some(p =>
      p.type === 'tauschen' && p.vonChef === currentUser &&
      ((p.tag === tag && p.slot === slot) || (p.nachTag === tag && p.nachSlot === slot))
    )
  }

  function handleSwapStart(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (swapSaving) return
    if (swapSource?.tag === tag && swapSource.slot === slot) { handleSwapCancel(); return }
    closeMealPanel()
    setSwapSource({ tag, slot, entry })
    setSwapTarget(null)
    setSwapChef1(null)
    setSwapChef2(null)
  }

  function handleSwapSelectTarget(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (!swapSource || swapSaving) return
    if (swapSource.tag === tag && swapSource.slot === slot) {
      setSwapSource(null)
      return
    }
    setSwapTarget({ tag, slot, entry })
    setSwapChef1(null)
    setSwapChef2(null)
  }

  function handleSwapCancel() {
    setSwapSource(null)
    setSwapTarget(null)
    setSwapChef1(null)
    setSwapChef2(null)
  }

  async function executeSwap(
    t1: string, s1: WochenSlot, e1: WeekPlanEntry,
    t2: string, s2: WochenSlot, e2: WeekPlanEntry,
    chef1Override?: Chef, chef2Override?: Chef,
  ) {
    setSwapSaving(true)
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const newPlan = applySwap(weekPlan, t1, s1, t2, s2, chef1Override, chef2Override)
    let newMealsData = { ...mealsData }
    let newShoppingList = shoppingList

    const pc1 = getPersonCountForSlot(t1, s1, attendance, mbs)
    const pc2 = getPersonCountForSlot(t2, s2, attendance, mbs)

    if (pc1 !== pc2) {
      const rezept1 = getMeal(mealsData, t1, s1, e1.gericht)
      const rezept2 = getMeal(mealsData, t2, s2, e2.gericht)
      if (rezept1 && isFullRecipe(rezept1) && (rezept1.personenAnzahl ?? pc1) !== pc2) {
        const rescaled = rescaleRecipeLocally(rezept1, pc2)
        newMealsData[e1.gericht] = rescaled
        newShoppingList = rescaleShoppingListMengen(newShoppingList, e1.gericht, rescaled.zutaten)
      }
      if (rezept2 && isFullRecipe(rezept2) && (rezept2.personenAnzahl ?? pc2) !== pc1) {
        const rescaled = rescaleRecipeLocally(rezept2, pc1)
        newMealsData[e2.gericht] = rescaled
        newShoppingList = rescaleShoppingListMengen(newShoppingList, e2.gericht, rescaled.zutaten)
      }
    }

    newShoppingList = swapShoppingItemsTags(newShoppingList, t1, s1, e1.gericht, t2, s2, e2.gericht)
    const r1ForSwap = newMealsData[e1.gericht] ?? getMeal(mealsData, t1, s1, e1.gericht)
    const r2ForSwap = newMealsData[e2.gericht] ?? getMeal(mealsData, t2, s2, e2.gericht)
    // Alte Slot-Keys löschen und neu mit fuerGericht schreiben (wie executeMove)
    delete newMealsData[mealsKey(t1, s1)]
    delete newMealsData[mealsKey(t2, s2)]
    if (r1ForSwap) newMealsData[mealsKey(t2, s2)] = { ...r1ForSwap, fuerGericht: e1.gericht }
    if (r2ForSwap) newMealsData[mealsKey(t1, s1)] = { ...r2ForSwap, fuerGericht: e2.gericht }

    await onWeekPlanChange(newPlan, newMealsData)
    await onShoppingListChange(newShoppingList)
    setSwapSaving(false)
    setSwapSource(null)
    setSwapTarget(null)
    setSwapChef1(null)
    setSwapChef2(null)
  }

  async function handleSwapConfirm() {
    if (!swapSource || !swapTarget) return
    const { tag: t1, slot: s1, entry: e1 } = swapSource
    const { tag: t2, slot: s2, entry: e2 } = swapTarget
    const canSwapDirectly = canEditWeek(currentUser, 'cw')
    if (!canSwapDirectly) {
      await onProposalsChange([...proposals, {
        id: crypto.randomUUID(),
        type: 'tauschen' as const,
        tag: t1, slot: s1,
        vonChef: currentUser,
        fuerChef: getWochenchef('cw'),
        nachTag: t2, nachSlot: s2,
        createdAt: new Date().toISOString(),
        weekStart: cwStart,
      }])
      setSwapSource(null)
      setSwapTarget(null)
      return
    }
    await executeSwap(t1, s1, e1, t2, s2, e2, swapChef1 ?? undefined, swapChef2 ?? undefined)
  }

  async function acceptSwapProposal(proposal: ChangeProposal) {
    const t1 = proposal.tag
    const s1 = proposal.slot!
    const t2 = proposal.nachTag!
    const s2 = proposal.nachSlot!
    const e1 = weekPlan.find(e => e.tag === t1 && e.slot === s1)
    const e2 = weekPlan.find(e => e.tag === t2 && e.slot === s2)
    if (!e1 || !e2) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
    await executeSwap(t1, s1, e1, t2, s2, e2)
  }

  function handleNwSwapStart(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (nwSwapSaving) return
    if (nwSwapSource?.tag === tag && nwSwapSource.slot === slot) { handleNwSwapCancel(); return }
    setNwSwapSource({ tag, slot, entry })
    setNwSwapTarget(null)
    setNwSwapChef1(null)
    setNwSwapChef2(null)
  }

  function handleNwSwapSelectTarget(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (!nwSwapSource || nwSwapSaving) return
    if (nwSwapSource.tag === tag && nwSwapSource.slot === slot) {
      setNwSwapSource(null)
      return
    }
    setNwSwapTarget({ tag, slot, entry })
    setNwSwapChef1(null)
    setNwSwapChef2(null)
  }

  function handleNwSwapCancel() {
    setNwSwapSource(null)
    setNwSwapTarget(null)
    setNwSwapChef1(null)
    setNwSwapChef2(null)
  }

  async function executeNwSwap(
    t1: string, s1: WochenSlot, e1: WeekPlanEntry,
    t2: string, s2: WochenSlot, e2: WeekPlanEntry,
    chef1Override?: Chef, chef2Override?: Chef,
  ) {
    if (!onNextWeekDataChange) return
    setNwSwapSaving(true)
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const nwAttendance = nextWeekData?.attendance ?? []
    const nwMealsDataOrig = nextWeekData?.mealsData ?? {}
    const newPlan = applySwap(nextWeekData?.plan ?? [], t1, s1, t2, s2, chef1Override, chef2Override)
    let newMealsData = { ...nwMealsDataOrig }
    let newShoppingList = nextWeekData?.shoppingList ?? []

    const pc1 = getPersonCountForSlot(t1, s1, nwAttendance, mbs)
    const pc2 = getPersonCountForSlot(t2, s2, nwAttendance, mbs)

    if (pc1 !== pc2) {
      const rezept1 = nwMealsDataOrig[e1.gericht]
      const rezept2 = nwMealsDataOrig[e2.gericht]
      if (rezept1 && isFullRecipe(rezept1) && (rezept1.personenAnzahl ?? pc1) !== pc2) {
        const rescaled = rescaleRecipeLocally(rezept1, pc2)
        newMealsData[e1.gericht] = rescaled
        newShoppingList = rescaleShoppingListMengen(newShoppingList, e1.gericht, rescaled.zutaten)
      }
      if (rezept2 && isFullRecipe(rezept2) && (rezept2.personenAnzahl ?? pc2) !== pc1) {
        const rescaled = rescaleRecipeLocally(rezept2, pc1)
        newMealsData[e2.gericht] = rescaled
        newShoppingList = rescaleShoppingListMengen(newShoppingList, e2.gericht, rescaled.zutaten)
      }
    }

    newShoppingList = swapShoppingItemsTags(newShoppingList, t1, s1, e1.gericht, t2, s2, e2.gericht)

    const nextMonday = nextWeekStart ?? getNextMondayIso()
    await onNextWeekDataChange({ plan: newPlan, mealsData: newMealsData, shoppingList: newShoppingList }, nextMonday)
    setNwSwapSaving(false)
    setNwSwapSource(null)
    setNwSwapTarget(null)
    setNwSwapChef1(null)
    setNwSwapChef2(null)
  }

  async function handleNwSwapConfirm() {
    if (!nwSwapSource || !nwSwapTarget) return
    const { tag: t1, slot: s1, entry: e1 } = nwSwapSource
    const { tag: t2, slot: s2, entry: e2 } = nwSwapTarget
    const canSwapDirectly = canEditWeek(currentUser, 'nw')
    if (!canSwapDirectly) {
      const nwFuerChef = getWochenchef('nw') || getOrgOrAdmin()
      if (!nwFuerChef) { console.warn('[proposal] NW-Chef unbekannt – nwtauschen-Proposal ignoriert'); setNwSwapSource(null); setNwSwapTarget(null); return }
      await onProposalsChange([...proposals, {
        id: crypto.randomUUID(),
        type: 'nwtauschen' as const,
        tag: t1, slot: s1,
        vonChef: currentUser,
        fuerChef: nwFuerChef,
        nachTag: t2, nachSlot: s2,
        createdAt: new Date().toISOString(),
        weekStart: nwStart,
      }])
      setNwSwapSource(null)
      setNwSwapTarget(null)
      return
    }
    await executeNwSwap(t1, s1, e1, t2, s2, e2, nwSwapChef1 ?? undefined, nwSwapChef2 ?? undefined)
  }

  async function acceptNwSwapProposal(proposal: ChangeProposal) {
    const t1 = proposal.tag
    const s1 = proposal.slot!
    const t2 = proposal.nachTag!
    const s2 = proposal.nachSlot!
    const nwCurrentPlan = nextWeekData?.plan ?? []
    const e1 = nwCurrentPlan.find(e => e.tag === t1 && e.slot === s1)
    const e2 = nwCurrentPlan.find(e => e.tag === t2 && e.slot === s2)
    if (!e1 || !e2) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
    await executeNwSwap(t1, s1, e1, t2, s2, e2)
  }

  async function doExecuteRemove(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    const newPlan = weekPlan.filter(e => !(e.tag === tag && e.slot === slot))
    const newMealsData = { ...mealsData }
    delete newMealsData[mealsKey(tag, slot)]
    const { list: newShoppingList } = removeShoppingItemsForDish(shoppingList, tag, slot, entry.gericht, false)
    await onWeekPlanChange(newPlan, newMealsData)
    await onShoppingListChange(newShoppingList)
    setRemoveConfirmKey(null)
  }

  async function executeRemove(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    const erledigte = shoppingList.filter(i => i.erledigt && i.tag === tag && i.slot === slot && i.gericht === entry.gericht && !i.nextWeek)
    if (erledigte.length > 0) {
      setRemoveConfirmKey(null)
      setRestzutatenDialog({
        tag, slot, entry,
        items: erledigte.map(i => ({
          item: i,
          checked: true,
          zuGefriertruhe: false,
          isMeatOrFish: classifyGericht(i.name) !== null,
        })),
      })
      return
    }
    await doExecuteRemove(tag, slot, entry)
  }

  async function confirmRestzutaten() {
    if (!restzutatenDialog) return
    const { tag, slot, entry, items } = restzutatenDialog
    const today = new Date().toISOString().slice(0, 10)
    const newPantryItems = [...pantryItems]
    const newFreezerItems = [...freezerItems]
    let saveError = false
    for (const { item, checked, zuGefriertruhe } of items) {
      if (!checked) continue
      const typ = classifyGericht(item.name)
      const emoji = typ === 'fisch' ? '🐟' : (typ === 'fleisch' ? '🥩' : '🥫')
      if (zuGefriertruhe) {
        const datum = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })
        const added = await addFreezerItem({ typ: 'roh', emoji, name: item.name, menge: item.menge || '', datum, ampel: 'yellow' })
        if (added) newFreezerItems.push(added)
        else saveError = true
      } else {
        const added = await addPantryItem({ emoji, name: item.name, menge: item.menge || '', ampel: 'yellow', baldVerbrauchen: true, datum: today })
        if (added) newPantryItems.push(added)
        else saveError = true
      }
    }
    onFreezerChange(newFreezerItems)
    onPantryChange?.(newPantryItems)
    setRestzutatenDialog(null)
    if (saveError) setError('Einige Zutaten konnten nicht in den Vorrat gelegt werden (Speichern fehlgeschlagen).')
    await doExecuteRemove(tag, slot, entry)
  }

  async function skipRestzutaten() {
    if (!restzutatenDialog) return
    const { tag, slot, entry } = restzutatenDialog
    setRestzutatenDialog(null)
    await doExecuteRemove(tag, slot, entry)
  }

  async function handleRemoveRequest(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (canEditWeek(currentUser, 'cw')) {
      await executeRemove(tag, slot, entry)
    } else {
      await onProposalsChange([...proposals, {
        id: crypto.randomUUID(),
        type: 'entfernen' as const,
        tag, slot,
        vonChef: currentUser,
        fuerChef: getWochenchef('cw'),
        createdAt: new Date().toISOString(),
        weekStart: cwStart,
      }])
      setRemoveConfirmKey(null)
    }
  }

  async function executeMove(
    srcTag: string, srcSlot: WochenSlot, srcEntry: WeekPlanEntry,
    dstTag: string, dstSlot: WochenSlot, dstNextWeek: boolean,
  ) {
    setMoveSaving(true)
    try {
      const srcItems = shoppingList.filter(i => i.tag === srcTag && i.slot === srcSlot && i.gericht === srcEntry.gericht && !i.nextWeek)
      const allErledigt = srcItems.length > 0 && srcItems.every(i => i.erledigt)
      const erledigteNames = srcItems.filter(i => i.erledigt).map(i => i.name.toLowerCase())
      const newEntry: WeekPlanEntry = {
        ...srcEntry,
        tag: dstTag,
        slot: dstSlot,
        ...(allErledigt ? { zutatenschonDa: true } : {}),
        ...(!allErledigt && erledigteNames.length > 0 ? { zutatenSchonGekauft: erledigteNames } : {}),
      }

      if (!dstNextWeek) {
        const existingDst = weekPlan.find(e => e.tag === dstTag && e.slot === dstSlot)
        let newPlan = weekPlan.filter(e => !(e.tag === srcTag && e.slot === srcSlot) && !(e.tag === dstTag && e.slot === dstSlot))
        newPlan = [...newPlan, newEntry]
        const newMealsData = { ...mealsData }
        delete newMealsData[mealsKey(srcTag, srcSlot)]
        if (existingDst) delete newMealsData[mealsKey(dstTag, dstSlot)]
        const srcRezept = getMeal(mealsData, srcTag, srcSlot, srcEntry.gericht)
        if (srcRezept) newMealsData[mealsKey(dstTag, dstSlot)] = srcRezept
        let newShoppingList = shoppingList
        if (existingDst) {
          const { list } = removeShoppingItemsForDish(newShoppingList, dstTag, dstSlot, existingDst.gericht, false)
          newShoppingList = list
        }
        newShoppingList = moveShoppingItemsForDish(newShoppingList, srcTag, srcSlot, srcEntry.gericht, false, dstTag, dstSlot, false)
        await onWeekPlanChange(newPlan, newMealsData)
        await onShoppingListChange(newShoppingList)
      } else {
        if (!onNextWeekDataChange) return
        const newPlan = weekPlan.filter(e => !(e.tag === srcTag && e.slot === srcSlot))
        const newMealsData = { ...mealsData }
        delete newMealsData[mealsKey(srcTag, srcSlot)]
        const { list: newShoppingListCurrent } = removeShoppingItemsForDish(shoppingList, srcTag, srcSlot, srcEntry.gericht, false)
        const srcNonErledigt = shoppingList.filter(i => !i.erledigt && i.tag === srcTag && i.slot === srcSlot && i.gericht === srcEntry.gericht && !i.nextWeek)
        const nwPlan = nextWeekData?.plan ?? []
        const nwMealsData = { ...(nextWeekData?.mealsData ?? {}) }
        const existingNwDst = nwPlan.find(e => e.tag === dstTag && e.slot === dstSlot)
        let newNwPlan = nwPlan.filter(e => !(e.tag === dstTag && e.slot === dstSlot))
        newNwPlan = [...newNwPlan, newEntry]
        if (existingNwDst) delete nwMealsData[mealsKey(dstTag, dstSlot)]
        const srcRezept = getMeal(mealsData, srcTag, srcSlot, srcEntry.gericht)
        if (srcRezept) { nwMealsData[srcEntry.gericht] = srcRezept; nwMealsData[mealsKey(dstTag, dstSlot)] = srcRezept }
        let newNwShoppingList = nextWeekData?.shoppingList ?? []
        if (existingNwDst) {
          const { list } = removeShoppingItemsForDish(newNwShoppingList, dstTag, dstSlot, existingNwDst.gericht, true)
          newNwShoppingList = list
        }
        const srcNonErledigtAsNw = srcNonErledigt.map(i => ({ ...i, tag: dstTag, slot: dstSlot as WochenSlot, nextWeek: true as const }))
        newNwShoppingList = [...newNwShoppingList, ...srcNonErledigtAsNw]
        const nextMonday = nextWeekStart ?? getNextMondayIso()
        await onWeekPlanChange(newPlan, newMealsData)
        await onShoppingListChange(newShoppingListCurrent)
        await onNextWeekDataChange({ plan: newNwPlan, mealsData: nwMealsData, shoppingList: newNwShoppingList }, nextMonday)
      }
    } finally {
      setMoveSaving(false)
      setMoveSource(null)
      setMovePendingTarget(null)
    }
  }

  async function handleMoveRequest(dstTag: string, dstSlot: WochenSlot, dstNextWeek: boolean) {
    if (!moveSource) return
    const { tag: srcTag, slot: srcSlot, entry: srcEntry } = moveSource
    const hasCw = canEditWeek(currentUser, 'cw')
    const hasNw = canEditWeek(currentUser, 'nw')
    if (!dstNextWeek) {
      // CW→CW
      if (hasCw) {
        const dstEntry = weekPlan.find(e => e.tag === dstTag && e.slot === dstSlot)
        if (dstEntry) { await executeSwap(srcTag, srcSlot, srcEntry, dstTag, dstSlot, dstEntry); return }
        await executeMove(srcTag, srcSlot, srcEntry, dstTag, dstSlot, false)
      } else {
        await onProposalsChange([...proposals, {
          id: crypto.randomUUID(),
          type: 'verschieben' as const,
          tag: srcTag, slot: srcSlot,
          vonChef: currentUser,
          fuerChef: getWochenchef('cw'),
          dstTag, dstSlot,
          createdAt: new Date().toISOString(),
          weekStart: cwStart,
        }])
        setMoveSource(null)
        setMovePendingTarget(null)
      }
    } else {
      // CW→NW: braucht Rechte auf BEIDEN Wochen
      if (hasCw && hasNw) {
        await executeMove(srcTag, srcSlot, srcEntry, dstTag, dstSlot, true)
      } else if (!hasCw) {
        // Ohne CW-Rechte: Vorschlag an CW-Chef (Quelle-Woche)
        await onProposalsChange([...proposals, {
          id: crypto.randomUUID(),
          type: 'verschieben' as const,
          tag: srcTag, slot: srcSlot,
          vonChef: currentUser,
          fuerChef: getWochenchef('cw'),
          dstTag, dstSlot, dstNextWeek: true,
          createdAt: new Date().toISOString(),
          weekStart: cwStart,
        }])
        setMoveSource(null)
        setMovePendingTarget(null)
      } else {
        // Hat CW-Rechte aber nicht NW-Rechte: Vorschlag an NW-Chef (Ziel-Woche)
        const nwFuerChef = getWochenchef('nw') || getOrgOrAdmin()
        if (!nwFuerChef) { console.warn('[proposal] NW-Chef unbekannt – verschieben-Proposal ignoriert'); setMoveSource(null); setMovePendingTarget(null); return }
        await onProposalsChange([...proposals, {
          id: crypto.randomUUID(),
          type: 'verschieben' as const,
          tag: srcTag, slot: srcSlot,
          vonChef: currentUser,
          fuerChef: nwFuerChef,
          dstTag, dstSlot, dstNextWeek: true,
          createdAt: new Date().toISOString(),
          weekStart: nwStart,
        }])
        setMoveSource(null)
        setMovePendingTarget(null)
      }
    }
  }

  async function acceptRemoveProposal(proposal: ChangeProposal) {
    const tag = proposal.tag
    const slot = proposal.slot!
    if (proposal.weekStart === nwStart && onNextWeekDataChange) {
      const nwPlan = nextWeekData?.plan ?? []
      const nwEntry = nwPlan.find(e => e.tag === tag && e.slot === slot)
      if (!nwEntry) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
      await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
      const newNwPlan = nwPlan.filter(e => !(e.tag === tag && e.slot === slot))
      const newNwMeals = { ...(nextWeekData?.mealsData ?? {}) }
      delete newNwMeals[mealsKey(tag, slot)]
      await onNextWeekDataChange({ plan: newNwPlan, mealsData: newNwMeals }, nextWeekStart ?? getNextMondayIso())
      return
    }
    const entry = weekPlan.find(e => e.tag === tag && e.slot === slot)
    if (!entry) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
    await executeRemove(tag, slot, entry)
  }

  async function acceptMoveProposal(proposal: ChangeProposal) {
    const srcTag = proposal.tag
    const srcSlot = proposal.slot!
    const dstTag = proposal.dstTag!
    const dstSlot = proposal.dstSlot!
    const dstNextWeek = proposal.dstNextWeek ?? false
    // NW→NW move proposal
    if (proposal.weekStart === nwStart && !dstNextWeek && onNextWeekDataChange) {
      const nwCurrentPlan = nextWeekData?.plan ?? []
      const nwSrcEntry = nwCurrentPlan.find(e => e.tag === srcTag && e.slot === srcSlot)
      if (!nwSrcEntry) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
      await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
      await executeNwToNwMove(srcTag, srcSlot, nwSrcEntry, dstTag, dstSlot)
      return
    }
    // CW→CW or CW→NW move proposal
    const srcEntry = weekPlan.find(e => e.tag === srcTag && e.slot === srcSlot)
    if (!srcEntry) { await onProposalsChange(proposals.filter(p => p.id !== proposal.id)); return }
    await onProposalsChange(proposals.filter(p => p.id !== proposal.id))
    await executeMove(srcTag, srcSlot, srcEntry, dstTag, dstSlot, dstNextWeek)
  }

  async function handleNwRemoveRequest(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    if (!onNextWeekDataChange || !nextWeekData?.plan) { setNwRemoveConfirmKey(null); return }
    if (canEditWeek(currentUser, 'nw')) {
      const newPlan = nextWeekData.plan.filter(e => !(e.tag === tag && e.slot === slot))
      const newMealsData = { ...(nextWeekData.mealsData ?? {}) }
      delete newMealsData[mealsKey(tag, slot)]
      const nextMonday = nextWeekStart ?? getNextMondayIso()
      const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: newMealsData }
      if (nextWeekData.planConfirmed ?? false) {
        const { list } = removeShoppingItemsForDish(nextWeekData.shoppingList ?? [], tag, slot, entry.gericht, false)
        toSave.shoppingList = list
      }
      await onNextWeekDataChange(toSave, nextMonday)
    } else {
      const nwFuerChef = getWochenchef('nw') || getOrgOrAdmin()
      if (!nwFuerChef) { console.warn('[proposal] NW-Chef unbekannt – entfernen-Proposal ignoriert'); setNwRemoveConfirmKey(null); return }
      await onProposalsChange([...proposals, {
        id: crypto.randomUUID(),
        type: 'entfernen' as const,
        tag, slot,
        vonChef: currentUser,
        fuerChef: nwFuerChef,
        createdAt: new Date().toISOString(),
        weekStart: nwStart,
      }])
    }
    setNwRemoveConfirmKey(null)
    void entry
  }

  async function executeNwToNwMove(srcTag: string, srcSlot: WochenSlot, srcEntry: WeekPlanEntry, dstTag: string, dstSlot: WochenSlot) {
    if (!onNextWeekDataChange || !nextWeekData?.plan) return
    const nwPlan = nextWeekData.plan
    const nwMealsData = { ...(nextWeekData.mealsData ?? {}) }
    const existingDst = nwPlan.find(e => e.tag === dstTag && e.slot === dstSlot)
    const newEntry: WeekPlanEntry = { ...srcEntry, tag: dstTag, slot: dstSlot }
    let newNwPlan = nwPlan.filter(e => !(e.tag === srcTag && e.slot === srcSlot) && !(e.tag === dstTag && e.slot === dstSlot))
    newNwPlan = [...newNwPlan, ...(existingDst ? [{ ...existingDst, tag: srcTag, slot: srcSlot }] : []), newEntry]
    delete nwMealsData[mealsKey(srcTag, srcSlot)]
    delete nwMealsData[mealsKey(dstTag, dstSlot)]
    const srcRezept = getMeal(nextWeekData.mealsData ?? {}, srcTag, srcSlot, srcEntry.gericht)
    if (srcRezept) nwMealsData[mealsKey(dstTag, dstSlot)] = srcRezept
    if (existingDst) {
      const dstRezept = getMeal(nextWeekData.mealsData ?? {}, dstTag, dstSlot, existingDst.gericht)
      if (dstRezept) nwMealsData[mealsKey(srcTag, srcSlot)] = dstRezept
    }
    const nextMonday = nextWeekStart ?? getNextMondayIso()
    const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newNwPlan, mealsData: nwMealsData }
    if (nextWeekData.planConfirmed ?? false) {
      const currentList = nextWeekData.shoppingList ?? []
      if (existingDst) {
        toSave.shoppingList = swapShoppingItemsTags(currentList, srcTag, srcSlot, srcEntry.gericht, dstTag, dstSlot, existingDst.gericht)
      } else {
        toSave.shoppingList = moveShoppingItemsForDish(currentList, srcTag, srcSlot, srcEntry.gericht, false, dstTag, dstSlot, false)
      }
    }
    await onNextWeekDataChange(toSave, nextMonday)
    setNwMoveSource(null)
    setNwMovePendingTarget(null)
  }

  function slotEssenLabel(tag: string, slot: WochenSlot): string {
    const anw = getSlotAnwesend(tag, slot)
    const day = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
    const gaeste = (day?.gaeste as number | undefined) ?? 0
    const total = anw.length + gaeste
    if (total === 0) return '0'
    if (anw.length === allChefIds.length && gaeste === 0) return 'alle'
    return `${total}${gaeste > 0 ? ` (${gaeste} Gast${gaeste > 1 ? 'e' : ''})` : ''}`
  }

  function codeToHuman(code: string | null): string {
    if (!code) return 'unbekannter Fehler'
    if (code === 'truncated') return 'Antwort zu lang – bitte nochmal versuchen'
    if (code === 'empty') return 'Leeres Rezept erhalten – bitte nochmal versuchen'
    if (code === 'format') return 'Format-Fehler'
    if (code === '429') return 'Fehler 429 (zu viele Anfragen)'
    if (code === 'network') return 'Netzwerk-Fehler'
    if (code === 'gen' || code === '500') return 'Server-Fehler'
    return `Fehler ${code}`
  }

  // Rezept-Detail öffnen: immer zuerst frisch aus DB laden, dann ggf. generieren.
  // Lock-Mechanismus verhindert, dass zwei Geräte gleichzeitig dasselbe Rezept erstellen.
  async function openRecipe(gericht: string, emoji: string, tag: string, slot: WochenSlot) {
    setSelectedMealName(gericht)
    setRecipeContext({ tag, slot, source: 'current', emoji })
    setRecipeErrorReason(null)
    const personCount = getPersonCountForSlot(tag, slot, attendance, members.length ? members : DEFAULT_MEMBERS)

    // Lokaler Cache-Treffer: kein DB-Call nötig
    setRecipeSourceNote(null)
    const localExisting = getMeal(mealsData, tag, slot, gericht)
    if (isFullRecipe(localExisting)) {
      if (localExisting!.personenAnzahl === personCount) {
        setRecipeSourceNote(localExisting!.quelle === 'rezeptbuch' ? '📖 Rezeptbuch' : null)
        return
      }
      // Person count differs → lokal skalieren, kein DB-Round-Trip (verhindert alte DB-Rezepte als Override)
      const slotK = mealsKey(tag, slot)
      const rescaled = rescaleRecipeLocally(localExisting!, personCount)
      const toSaveLocal: Rezept = { ...rescaled, personenAnzahl: personCount }
      setRecipeSourceNote((localExisting!.quelle === 'rezeptbuch' ? '📖 Rezeptbuch' : '📋 Lokal') + ` (auf ${personCount} P. skaliert)`)
      void onWeekPlanChange(weekPlan, { ...mealsData, [gericht]: toSaveLocal, [slotK]: { ...toSaveLocal, fuerGericht: gericht } })
      if (planConfirmed) void onShoppingListChange(rescaleShoppingListMengen(shoppingList, gericht, rescaled.zutaten, false))
      return
    }

    setRecipeLoading(gericht)
    try {
      const slotKey = mealsKey(tag, slot)
      const lockKey = `__gen:${gericht}`

      // 1. Frisch aus DB laden (Fehler hier: trotzdem weiter mit leerem Stand)
      let freshRaw: Record<string, Rezept> = {}
      try {
        freshRaw = await fetchFreshMealsData()
      } catch {
        // DB nicht erreichbar → mit lokalen Daten fortfahren
      }
      const fresh = Object.fromEntries(Object.entries(freshRaw).filter(([k]) => !k.startsWith('__gen:')))
      const freshRecipe = getMeal(fresh, tag, slot, gericht)

      if (isFullRecipe(freshRecipe)) {
        if (freshRecipe!.personenAnzahl === personCount) {
          setRecipeSourceNote(freshRecipe!.quelle === 'rezeptbuch' ? '📖 Rezeptbuch (DB)' : null)
          await onWeekPlanChange(weekPlan, { ...mealsData, ...fresh })
          return
        }
        const rescaled = rescaleRecipeLocally(freshRecipe!, personCount)
        setRecipeSourceNote((freshRecipe!.quelle === 'rezeptbuch' ? '📖 Rezeptbuch (DB)' : null))
        const withRescaled = { ...fresh, [gericht]: { ...rescaled, personenAnzahl: personCount }, [slotKey]: { ...rescaled, personenAnzahl: personCount } }
        await onWeekPlanChange(weekPlan, withRescaled)
        await onShoppingListChange(rescaleShoppingListMengen(shoppingList, gericht, rescaled.zutaten, false))
        return
      }

      // 2. Lock prüfen: läuft bereits eine Erstellung auf einem anderen Gerät?
      const lockEntry = freshRaw[lockKey] as (Rezept & { generatedAt?: string }) | undefined
      if (lockEntry?.name === '__generating' && lockEntry.generatedAt) {
        const lockAge = Date.now() - new Date(lockEntry.generatedAt).getTime()
        if (lockAge < 70 * 1000) {
          // Warten bis fertiges Rezept da ist (max 70 Sekunden)
          for (let i = 0; i < 20; i++) {
            await new Promise<void>(resolve => setTimeout(resolve, 3000))
            const polledRaw = await fetchFreshMealsData()
            const polled = Object.fromEntries(Object.entries(polledRaw).filter(([k]) => !k.startsWith('__gen:')))
            const polledRecipe = getMeal(polled, tag, slot, gericht)
            if (isFullRecipe(polledRecipe)) {
              await onWeekPlanChange(weekPlan, { ...mealsData, ...polled })
              return
            }
            const pl = polledRaw[lockKey] as (Rezept & { generatedAt?: string }) | undefined
            if (!pl || pl.name !== '__generating') break
          }
          // Timeout oder Lock abgelaufen → selbst generieren
        }
      }

      // 3. Lock setzen (Best-effort: bei Fehler trotzdem generieren)
      const lockSentinel = { name: '__generating', emoji: '', zutaten: [], schritte: [], minuten: 0, schwierigkeit: '', generatedAt: new Date().toISOString() } as unknown as Rezept
      try {
        await saveMealsDataOnly({ ...freshRaw, [lockKey]: lockSentinel })
      } catch {
        // Lock-Schreiben fehlgeschlagen – ohne Lock fortfahren
      }

      // 4. Rezept generieren
      try {
        const bookDebugNote = rezeptbuchEntries.length === 0
          ? 'Rémy – Rezeptbuch nicht geladen'
          : findInRezeptbuch(gericht, rezeptbuchEntries)
            ? `Rezeptbuch (${rezeptbuchEntries.length} Einträge)`
            : `Rémy – kein Treffer für '${gericht}' (${rezeptbuchEntries.length} Einträge im Buch)`
        const rezept = await getRecipeForDish(gericht, emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, personCount, undefined, undefined, rezeptbuchEntries)
        if (rezept) {
          setRecipeSourceNote(rezept.quelle === 'rezeptbuch' ? '📖 Rezeptbuch' : bookDebugNote)
          const toSave: Rezept = {
            ...rezept,
            personenAnzahl: personCount,
            ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : (freshRecipe?.ersetzteZutaten ?? []),
          }
          // 5. Nur in DB schreiben; Buch-Rezepte immer speichern (force=true), generierte nur wenn noch keines da
          const savedMeals = await mergeRecipeToDb(gericht, slotKey, toSave, rezept.quelle === 'rezeptbuch', 'WocheScreen-openRecipe')
          // e: Defensiv – falls Slot nach dem Speichern noch immer ein Stub ist
          const savedSlot = savedMeals[slotKey] ?? savedMeals[gericht]
          if (!savedSlot || !isFullRecipe(savedSlot)) {
            setRecipeErrorReason('Rezept konnte nicht gespeichert werden – bitte nochmal versuchen')
            return
          }
          // f: Einkaufsliste nach erfolgreichem Laden aktualisieren (nur wenn Plan bestätigt)
          if (planConfirmed) {
            const planEntry = weekPlan.find(e => e.tag === tag && e.slot === slot)
            if (planEntry) await onShoppingListChange(rewriteShoppingItemsForDish(shoppingList, planEntry, savedSlot, false))
          }
          await onWeekPlanChange(weekPlan, { ...mealsData, ...savedMeals })
        } else {
          try { const c = await fetchFreshMealsData(); delete c[lockKey]; await saveMealsDataOnly(c) } catch { /* ignorieren */ }
          setRecipeErrorReason(codeToHuman(getLastRecipeErrorCode()))
        }
      } catch {
        try { const c = await fetchFreshMealsData(); delete c[lockKey]; await saveMealsDataOnly(c) } catch { /* ignorieren */ }
        setRecipeErrorReason(codeToHuman(getLastRecipeErrorCode()) ?? 'unbekannter Fehler')
      }
    } catch (err) {
      // Unerwarteter Fehler (z.B. DB-Verbindung während Lock-Polling)
      setRecipeErrorReason(err instanceof Error && err.message ? `Fehler: ${err.message}` : 'unbekannter Fehler')
    } finally {
      setRecipeLoading(null)
    }
  }

  // Nächste-Woche-Vorschlag (lokal, noch nicht gespeichert): Rezept lazy nachladen
  async function openNwPendingRecipe(gericht: string, emoji: string, tag: string, slot: WochenSlot) {
    setSelectedMealName(gericht)
    setRecipeContext({ tag, slot, source: 'nwPending', emoji })
    setRecipeErrorReason(null)
    const existing = nwPendingMeals[gericht]
    const nwAtt = nextWeekData?.attendance ?? []
    const personCount = getPersonCountForSlot(tag, slot, nwAtt, members.length ? members : DEFAULT_MEMBERS)
    if (isFullRecipe(existing) && existing?.personenAnzahl === personCount) return
    setRecipeLoading(gericht)
    try {
      if (isFullRecipe(existing) && existing!.personenAnzahl !== undefined && existing!.personenAnzahl !== personCount) {
        const rescaled = rescaleRecipeLocally(existing!, personCount)
        setNwPendingMeals(prev => ({ ...prev, [gericht]: rescaled }))
        return
      }
      const rezept = await getRecipeForDish(gericht, emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, personCount, undefined, undefined, rezeptbuchEntries)
      if (rezept) {
        setNwPendingMeals(prev => ({
          ...prev,
          [gericht]: { ...rezept, personenAnzahl: personCount, ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : (prev[gericht]?.ersetzteZutaten ?? []) },
        }))
      } else {
        setRecipeErrorReason(codeToHuman(getLastRecipeErrorCode()))
      }
    } catch (err) {
      setRecipeErrorReason(err instanceof Error && err.message ? `Fehler: ${err.message}` : 'unbekannter Fehler')
    } finally {
      setRecipeLoading(null)
    }
  }

  // Plan-Vorschau (aktuelle Woche, noch nicht übernommen): Rezept lazy nachladen
  async function openPendingPlanRecipe(gericht: string, emoji: string, tag: string, slot: WochenSlot) {
    planViewRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
    setSelectedMealName(gericht)
    setRecipeContext({ tag, slot, source: 'pending', emoji })
    setRecipeErrorReason(null)
    const existing = pendingPlanMeals[gericht]
    const personCount = getPersonCountForSlot(tag, slot, attendance, members.length ? members : DEFAULT_MEMBERS)
    if (isFullRecipe(existing) && existing?.personenAnzahl === personCount) return
    setRecipeLoading(gericht)
    try {
      if (isFullRecipe(existing) && existing!.personenAnzahl !== undefined && existing!.personenAnzahl !== personCount) {
        const rescaled = rescaleRecipeLocally(existing!, personCount)
        setPendingPlanMeals(prev => ({ ...prev, [gericht]: rescaled }))
        return
      }
      const pendingEntry = pendingPlan.find(e => e.tag === tag && e.slot === slot)
      const rezept = await getRecipeForDish(gericht, emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, personCount, allergenCheckMembers, pendingEntry?.mahlzeitTyp as 'leicht' | 'normal' | undefined, rezeptbuchEntries)
      if (rezept) {
        setPendingPlanMeals(prev => ({
          ...prev,
          [gericht]: { ...rezept, personenAnzahl: personCount, ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : (prev[gericht]?.ersetzteZutaten ?? []) },
        }))
      } else {
        setRecipeErrorReason(codeToHuman(getLastRecipeErrorCode()))
      }
    } catch (err) {
      setRecipeErrorReason(err instanceof Error && err.message ? `Fehler: ${err.message}` : 'unbekannter Fehler')
    } finally {
      setRecipeLoading(null)
    }
  }

  // Nächste-Woche-Plan (gespeichert): Rezept lazy nachladen und persistieren
  async function openNwSavedRecipe(gericht: string, emoji: string, tag: string, slot: WochenSlot) {
    setSelectedMealName(gericht)
    setRecipeContext({ tag, slot, source: 'nwSaved', emoji })
    setRecipeErrorReason(null)
    const existing = getMeal(nextWeekData?.mealsData ?? {}, tag, slot, gericht)
    const nwAtt = nextWeekData?.attendance ?? []
    const personCount = getPersonCountForSlot(tag, slot, nwAtt, members.length ? members : DEFAULT_MEMBERS)
    if (isFullRecipe(existing) && existing?.personenAnzahl === personCount) return
    if (!onNextWeekDataChange) return
    setRecipeLoading(gericht)
    try {
      const nextMonday = nextWeekStart ?? getNextMondayIso()
      if (isFullRecipe(existing) && existing!.personenAnzahl !== undefined && existing!.personenAnzahl !== personCount) {
        const rescaled = rescaleRecipeLocally(existing!, personCount)
        const nwList = nextWeekData?.shoppingList ?? []
        await onNextWeekDataChange({
          mealsData: { ...(nextWeekData?.mealsData ?? {}), [gericht]: rescaled, [mealsKey(tag, slot)]: { ...rescaled, fuerGericht: gericht } },
          shoppingList: rescaleShoppingListMengen(nwList, gericht, rescaled.zutaten, false),
        }, nextMonday)
        if (shoppingList.some(i => i.gericht === gericht && !!i.nextWeek && !i.erledigt)) {
          await onShoppingListChange(rescaleShoppingListMengen(shoppingList, gericht, rescaled.zutaten, true))
        }
        return
      }
      const rezept = await getRecipeForDish(gericht, emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, personCount, allergenCheckMembers, undefined, rezeptbuchEntries)
      if (rezept) {
        const merged: Rezept = { ...rezept, personenAnzahl: personCount, ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : (existing?.ersetzteZutaten ?? []) }
        await onNextWeekDataChange({ mealsData: { ...(nextWeekData?.mealsData ?? {}), [gericht]: merged, [mealsKey(tag, slot)]: { ...merged, fuerGericht: gericht } } }, nextMonday)
      } else {
        setRecipeErrorReason(codeToHuman(getLastRecipeErrorCode()))
      }
    } catch (err) {
      setRecipeErrorReason(err instanceof Error && err.message ? `Fehler: ${err.message}` : 'unbekannter Fehler')
    } finally {
      setRecipeLoading(null)
    }
  }

  async function handleSaveToBook(rezept: Rezept) {
    if (!onSaveToBook) return
    setSaveToBookLoading(true)
    try {
      await onSaveToBook(rezept)
      setSavedToBookName(rezept.name)
      setTimeout(() => setSavedToBookName(null), 3000)
    } finally {
      setSaveToBookLoading(false)
    }
  }

  // Rezept fürs Modal auflösen – über alle Stores (Plan-Vorschau, aktuelle Woche, NW-Vorschlag, NW-gespeichert)
  function selectedRezept(name: string): Rezept | null {
    const curMeal = recipeContext ? getMeal(mealsData, recipeContext.tag, recipeContext.slot, name) : mealsData[name]
    const nwMeal = recipeContext ? getMeal(nextWeekData?.mealsData ?? {}, recipeContext.tag, recipeContext.slot, name) : nextWeekData?.mealsData?.[name]
    const cands = [pendingPlanMeals[name], curMeal, nwPendingMeals[name], nwMeal]
    return cands.find(r => isFullRecipe(r)) ?? cands.find((r): r is Rezept => !!r) ?? null
  }

  async function rewriteRecipe() {
    if (!recipeContext || !selectedMealName) return
    const { tag, slot, source, emoji } = recipeContext
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const att = (source === 'nwPending' || source === 'nwSaved') ? (nextWeekData?.attendance ?? []) : attendance
    const personCount = getPersonCountForSlot(tag, slot, att, mbs)
    setRecipeLoading(selectedMealName)
    try {
      const rezept = await generateRecipe(selectedMealName, emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, personCount, allergenCheckMembers)
      if (!rezept) {
        const code = getLastRecipeErrorCode()
        setError(`Rémy konnte das Rezept nicht erstellen${code ? ` (Fehler ${code})` : ''} – bitte später erneut versuchen.`)
        return
      }
      const merged: Rezept = { ...rezept, personenAnzahl: personCount, ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : [] }
      if (source === 'current') {
        const slotK = mealsKey(tag, slot)
        await onWeekPlanChange(weekPlan, { ...mealsData, [selectedMealName]: merged, [slotK]: { ...merged, fuerGericht: selectedMealName } })
        if (planConfirmed) {
          const entry = weekPlan.find(e => e.tag === tag && e.slot === slot)
          if (entry) await onShoppingListChange(rewriteShoppingItemsForDish(shoppingList, entry, merged, false))
        }
      } else if (source === 'pending') {
        setPendingPlanMeals(prev => ({ ...prev, [selectedMealName]: merged }))
      } else if (source === 'nwPending') {
        setNwPendingMeals(prev => ({ ...prev, [selectedMealName]: merged }))
      } else if (source === 'nwSaved' && onNextWeekDataChange) {
        const nextMonday = nextWeekStart ?? getNextMondayIso()
        const entry = (nextWeekData?.plan ?? []).find(e => e.tag === tag && e.slot === slot)
        const nwList = nextWeekData?.shoppingList ?? []
        await onNextWeekDataChange({
          mealsData: { ...(nextWeekData?.mealsData ?? {}), [selectedMealName]: merged, [mealsKey(tag, slot)]: { ...merged, fuerGericht: selectedMealName } },
          ...(entry ? { shoppingList: rewriteShoppingItemsForDish(nwList, entry, merged, false) } : {}),
        }, nextMonday)
        if (entry && shoppingList.some(i => i.gericht === entry.gericht && !!i.nextWeek && !i.erledigt)) {
          await onShoppingListChange(rewriteShoppingItemsForDish(shoppingList, entry, merged, true))
        }
      }
    } finally {
      setRecipeLoading(null)
    }
  }

  async function handleAdjustRecipe(wunsch: string) {
    if (!recipeContext || !selectedMealName) return
    const { tag, slot, source, emoji } = recipeContext
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const att = (source === 'nwPending' || source === 'nwSaved') ? (nextWeekData?.attendance ?? []) : attendance
    const personCount = getPersonCountForSlot(tag, slot, att, mbs)
    const existing = selectedRezept(selectedMealName)
    if (!existing) return
    setAdjustAllergieHinweise([])
    setRecipeLoading(selectedMealName)
    try {
      const result = await adjustRecipe(existing, wunsch, personCount, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, allergenCheckMembers)
      if (!result) return
      const { rezept, allergieHinweise } = result
      const merged: Rezept = { ...rezept, personenAnzahl: personCount, ersetzteZutaten: rezept.ersetzteZutaten?.length ? rezept.ersetzteZutaten : (existing.ersetzteZutaten ?? []) }
      if (allergieHinweise.length > 0) setAdjustAllergieHinweise(allergieHinweise)
      setAfterAdjustMealName(selectedMealName)
      if (source === 'current') {
        const slotK = mealsKey(tag, slot)
        await onWeekPlanChange(weekPlan, { ...mealsData, [selectedMealName]: merged, [slotK]: { ...merged, fuerGericht: selectedMealName } })
        if (planConfirmed) {
          const entry = weekPlan.find(e => e.tag === tag && e.slot === slot)
          if (entry) await onShoppingListChange(rewriteShoppingItemsForDish(shoppingList, entry, merged, false))
        }
      } else if (source === 'pending') {
        setPendingPlanMeals(prev => ({ ...prev, [selectedMealName]: merged }))
      } else if (source === 'nwPending') {
        setNwPendingMeals(prev => ({ ...prev, [selectedMealName]: merged }))
      } else if (source === 'nwSaved' && onNextWeekDataChange) {
        const nextMonday = nextWeekStart ?? getNextMondayIso()
        const entry = (nextWeekData?.plan ?? []).find(e => e.tag === tag && e.slot === slot)
        const nwList = nextWeekData?.shoppingList ?? []
        await onNextWeekDataChange({
          mealsData: { ...(nextWeekData?.mealsData ?? {}), [selectedMealName]: merged, [mealsKey(tag, slot)]: { ...merged, fuerGericht: selectedMealName } },
          ...(entry ? { shoppingList: rewriteShoppingItemsForDish(nwList, entry, merged, false) } : {}),
        }, nextMonday)
        if (entry && shoppingList.some(i => i.gericht === entry.gericht && !!i.nextWeek && !i.erledigt)) {
          await onShoppingListChange(rewriteShoppingItemsForDish(shoppingList, entry, merged, true))
        }
      }
    } finally {
      setRecipeLoading(null)
    }
  }

  async function startPlanning(neuTageOverride?: string[]) {
    if (weekPlan.length > 0 && !window.confirm('Bestehenden Plan wirklich verwerfen?')) return
    setShowWeekHint(false)
    setView('plan')
    setPlanState('loading')
    setError('')
    try {
      const historyDishes = await loadHistoryDishes(4)
      const mergedLastDishes = [...new Set([...historyDishes, ...lastDishes])].slice(0, 40)
      const vermeidenList = rezeptbuchEntries.filter(e => e.vermeiden).map(e => e.rezept.name)
      const empfehlenList = rezeptbuchEntries
        .filter(e => { const avg = computeRatingAvg(dishRatings, e.rezept.name); return avg && avg.avg >= 4 && avg.count >= 2 })
        .map(e => e.rezept.name)
      const rezeptbuchNamen = rezeptbuchEntries
        .filter(e => !e.vermeiden)
        .filter(e => !mergedLastDishes.some(d => d.toLowerCase() === e.rezept.name.toLowerCase()))
        .sort((a, b) => {
          const avgA = a.anzahlStimmen > 0 ? a.sterneSumme / a.anzahlStimmen : 0
          const avgB = b.anzahlStimmen > 0 ? b.sterneSumme / b.anzahlStimmen : 0
          return avgB - avgA
        })
        .slice(0, 30)
        .map(e => e.rezept.name)
      const { plan: newPlan, mealsData: newMeals } = await generateWeekPlan({
        mittagsloseTage: effectiveMtl,
        planWE: effectivePlanWE,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        behaltene: [],
        neuTage: neuTageOverride ?? activeDays,
        wishes,
        familyPrompt,
        memberIds,
        lastDishes: mergedLastDishes,
        gaesteProTag: gaesteProTag.length > 0 ? gaesteProTag : undefined,
        mahlzeitenKonfig: defaultMealConfig,
        vermeidenList: vermeidenList.length > 0 ? vermeidenList : undefined,
        empfehlenList: empfehlenList.length > 0 ? empfehlenList : undefined,
        ernährungsHinweis,
        rezeptbuchNamen: rezeptbuchNamen.length > 0 ? rezeptbuchNamen : undefined,
      })
      setPendingPlan(newPlan)
      setPendingPlanMeals(newMeals)
      closeMealPanel()
      setPlanState('results')
    } catch (err) {
      const rawMsg = err instanceof Error && err.message ? err.message : ''
      const code = rawMsg.startsWith('API_') ? rawMsg.slice(4) : null
      const humanMsg = code ? codeToHuman(code) : (rawMsg || 'Bitte erneut versuchen.')
      setError(`Rémy konnte nicht planen: ${humanMsg}`)
      setView('home')
    }
  }

  async function acceptPlan() {
    setSaving(true)
    const mergedMeals = migrateMealsDataAddSlotKeys(pendingPlan, { ...mealsData, ...pendingPlanMeals })
    const isChefConfirm = currentUser === wochenchef
    const planSnapshot = pendingPlan
    await onWeekPlanChange(planSnapshot, mergedMeals)
    await onPlanConfirm?.(planSnapshot)
    await onPlanConfirmedChange(isChefConfirm)

    // Auto-Entfernen aus Gefriertruhe: für Reste-Gerichte exakt matchen,
    // für gefriertruhe-Gerichte per exakter Namensübereinstimmung
    const matchedIds = new Set<string>()
    for (const entry of pendingPlan) {
      if (entry.quelle !== 'reste' && entry.quelle !== 'gefriertruhe') continue
      const searchName = entry.quelle === 'reste'
        ? entry.gericht.replace(/^Reste:\s*/i, '').trim()
        : entry.gericht
      const match = freezerItems.find(
        f => !matchedIds.has(f.id) && f.name.toLowerCase() === searchName.toLowerCase()
      )
      if (match) {
        matchedIds.add(match.id)
        await deleteFreezerItem(match.id)
      }
    }
    if (matchedIds.size > 0) {
      onFreezerChange(freezerItems.filter(f => !matchedIds.has(f.id)))
    }

    // Hinweis anzeigen wenn Speisekammer-Einträge im Plan sind
    const hatSpeisekammer = pendingPlan.some(e => e.quelle === 'speisekammer')
    if (hatSpeisekammer) setVorratHinweis(true)

    // Gerichte-History aktualisieren (Abend-Gerichte, keine Reste)
    const neueAbendGerichte = [...new Set(
      pendingPlan
        .filter(e => e.slot === 'Abend' && !e.gericht.startsWith('Reste:'))
        .map(e => e.gericht)
    )]
    const aktualisierteHistory = [...new Set([...neueAbendGerichte, ...lastDishes])].slice(0, 24)
    await saveLastDishes(aktualisierteHistory)

    setSaving(false)
    setPendingPlan([])
    setPendingPlanMeals({})
    setPlanState('options')
    setView('home')
    // Rezepte im Hintergrund nachladen – blockiert die Oberfläche nicht
    if (isChefConfirm) {
      const mbs = members.length ? members : DEFAULT_MEMBERS
      const pc = (tag: string, slot: WochenSlot) => getPersonCountForSlot(tag, slot, attendance, mbs)
      void loadMissingRecipes(planSnapshot, mergedMeals, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, pc, allergenCheckMembers)
        .then(full => onWeekPlanChange(planSnapshot, full))
    }
  }

  async function confirmAsChef() {
    setSaving(true)

    // Gewählte Alternativen in weekPlan übernehmen
    let finalPlan = [...weekPlan]
    const confirmedAlts: { gericht: string; emoji: string; tag: string; slot: WochenSlot }[] = []
    for (const [key, selectedId] of Object.entries(chefAltSelection)) {
      if (selectedId === 'original') continue
      const wish = wishes.find(w => w.id === selectedId)
      if (!wish || wish.type !== 'alternative') continue
      const dashIdx = key.lastIndexOf('-')
      const tag = key.slice(0, dashIdx)
      const slot = key.slice(dashIdx + 1) as WochenSlot
      finalPlan = finalPlan.map(e =>
        e.tag === tag && e.slot === slot
          ? { ...e, gericht: wish.dishName, emoji: wish.emoji }
          : e
      )
      if (!getMeal(mealsData, tag, slot, wish.dishName)) confirmedAlts.push({ gericht: wish.dishName, emoji: wish.emoji, tag, slot })
    }

    // Rezepte für neu bestätigte Alternativ-Gerichte laden (nötig vor dem Speichern)
    const newMeals: Record<string, Rezept> = {}
    const freezerStr = getFreezerListString(freezerItems)
    const pantryStr = getPantryListString(pantryItems)
    const membersForCount = members.length ? members : DEFAULT_MEMBERS
    await Promise.all(confirmedAlts.map(async ({ gericht, emoji, tag, slot }) => {
      const personCount = getPersonCountForSlot(tag, slot, attendance, membersForCount)
      const rezept = await getRecipeForDish(gericht, emoji, freezerStr, pantryStr, familyPrompt, personCount, undefined, undefined, rezeptbuchEntries)
      if (rezept) {
        const r = { ...rezept, personenAnzahl: personCount }
        newMeals[gericht] = r
        newMeals[mealsKey(tag, slot)] = r
      }
    }))
    const altMealsData = migrateMealsDataAddSlotKeys(finalPlan, { ...mealsData, ...newMeals })
    const pcCallback = (tag: string, slot: WochenSlot) => getPersonCountForSlot(tag, slot, attendance, membersForCount)

    // Aktivierte Ergänzungen an Einkaufsliste übergeben
    const newItems: ShoppingItem[] = []
    for (const wishId of chefErgaenzungIds) {
      const wish = wishes.find(w => w.id === wishId)
      if (!wish || wish.type !== 'ergaenzung') continue
      const meal = weekPlan.find(e => e.tag === wish.tag && e.slot === wish.slot)
      for (const part of wish.text.split(/[,;]/).map(s => s.trim()).filter(Boolean)) {
        newItems.push({
          id: crypto.randomUUID(),
          name: part,
          menge: '',
          kategorie: 'Sonstiges',
          erledigt: false,
          tag: wish.tag,
          slot: wish.slot,
          gericht: meal?.gericht,
        })
      }
    }

    const newWishes = wishes.filter(w => w.postConfirm)
    // Plan sofort mit Alt-Rezepten speichern, ohne auf alle Rezepte zu warten
    await onWeekPlanAndWishesChange(finalPlan, altMealsData, newWishes)
    if (newItems.length > 0) {
      await onShoppingListChange([...shoppingList, ...newItems])
    }
    await onPlanConfirmedChange(true)

    setChefAltSelection({})
    setChefErgaenzungIds([])
    setSaving(false)
    // Restliche fehlende/veraltete Rezepte im Hintergrund nachladen
    void loadMissingRecipes(finalPlan, altMealsData, freezerStr, pantryStr, familyPrompt, pcCallback, allergenCheckMembers)
      .then(rawFull => onWeekPlanChange(finalPlan, migrateMealsDataAddSlotKeys(finalPlan, rawFull)))
  }

  async function festmachenPlan() {
    setSaving(true)
    const mbs = members.length ? members : DEFAULT_MEMBERS
    const pc = (tag: string, slot: WochenSlot) => getPersonCountForSlot(tag, slot, attendance, mbs)
    const freezerStr = getFreezerListString(freezerItems)
    const pantryStr = getPantryListString(pantryItems)
    let finalPlan: WeekPlanEntry[]
    let finalMeals: Record<string, Rezept>

    if (pendingPlan.length > 0) {
      finalPlan = pendingPlan
      finalMeals = migrateMealsDataAddSlotKeys(finalPlan, { ...mealsData, ...pendingPlanMeals })
      const matchedIds = new Set<string>()
      for (const entry of pendingPlan) {
        if (entry.quelle !== 'reste' && entry.quelle !== 'gefriertruhe') continue
        const searchName = entry.quelle === 'reste' ? entry.gericht.replace(/^Reste:\s*/i, '').trim() : entry.gericht
        const match = freezerItems.find(f => !matchedIds.has(f.id) && f.name.toLowerCase() === searchName.toLowerCase())
        if (match) { matchedIds.add(match.id); await deleteFreezerItem(match.id) }
      }
      if (matchedIds.size > 0) onFreezerChange(freezerItems.filter(f => !matchedIds.has(f.id)))
      if (pendingPlan.some(e => e.quelle === 'speisekammer')) setVorratHinweis(true)
      const neueAbendGerichte = [...new Set(pendingPlan.filter(e => e.slot === 'Abend' && !e.gericht.startsWith('Reste:')).map(e => e.gericht))]
      await saveLastDishes([...new Set([...neueAbendGerichte, ...lastDishes])].slice(0, 24))
      await onWeekPlanChange(finalPlan, finalMeals)
      await onPlanConfirm?.(finalPlan)
    } else {
      finalPlan = [...weekPlan]
      finalMeals = { ...mealsData }
      const confirmedAlts: { gericht: string; emoji: string; tag: string; slot: WochenSlot }[] = []
      for (const [key, selectedId] of Object.entries(chefAltSelection)) {
        if (selectedId === 'original') continue
        const wish = wishes.find(w => w.id === selectedId)
        if (!wish || wish.type !== 'alternative') continue
        const dashIdx = key.lastIndexOf('-')
        const altTag = key.slice(0, dashIdx)
        const altSlot = key.slice(dashIdx + 1) as WochenSlot
        finalPlan = finalPlan.map(e => e.tag === altTag && e.slot === altSlot ? { ...e, gericht: wish.dishName, emoji: wish.emoji } : e)
        if (!getMeal(finalMeals, altTag, altSlot, wish.dishName)) confirmedAlts.push({ gericht: wish.dishName, emoji: wish.emoji, tag: altTag, slot: altSlot })
      }
      await Promise.all(confirmedAlts.map(async ({ gericht, emoji, tag, slot }) => {
        const personCount = pc(tag, slot)
        const rezept = await getRecipeForDish(gericht, emoji, freezerStr, pantryStr, familyPrompt, personCount, undefined, undefined, rezeptbuchEntries)
        if (rezept) { const r = { ...rezept, personenAnzahl: personCount }; finalMeals[gericht] = r; finalMeals[mealsKey(tag, slot)] = r }
      }))
      const newItems: ShoppingItem[] = []
      for (const wishId of chefErgaenzungIds) {
        const wish = wishes.find(w => w.id === wishId)
        if (!wish || wish.type !== 'ergaenzung') continue
        const meal = weekPlan.find(e => e.tag === wish.tag && e.slot === wish.slot)
        for (const part of wish.text.split(/[,;]/).map(s => s.trim()).filter(Boolean)) {
          newItems.push({ id: crypto.randomUUID(), name: part, menge: '', kategorie: 'Sonstiges', erledigt: false, tag: wish.tag, slot: wish.slot, gericht: meal?.gericht })
        }
      }
      if (newItems.length > 0) await onShoppingListChange([...shoppingList, ...newItems])
      const newWishes = wishes.filter(w => w.postConfirm)
      await onWeekPlanAndWishesChange(finalPlan, finalMeals, newWishes)
    }

    await onPlanConfirmedChange(true)
    setChefAltSelection({})
    setChefErgaenzungIds([])
    setSaving(false)
    setPendingPlan([])
    setPendingPlanMeals({})
    setPlanState('options')
    setView('home')

    void loadMissingRecipes(finalPlan, finalMeals, freezerStr, pantryStr, familyPrompt, pc, allergenCheckMembers)
      .then(rawFull => {
        const full = migrateMealsDataAddSlotKeys(finalPlan, rawFull)
        void onWeekPlanChange(finalPlan, full)
        const list = generateShoppingList(finalPlan, full)
        void onShoppingListChange(list)
      })
  }

  async function confirmNachtraege() {
    setSaving(true)
    const newItems: ShoppingItem[] = []
    for (const wishId of nachtragsIds) {
      const wish = wishes.find(w => w.id === wishId)
      if (!wish || wish.type !== 'ergaenzung') continue
      const meal = weekPlan.find(e => e.tag === wish.tag && e.slot === wish.slot)
      for (const part of wish.text.split(/[,;]/).map(s => s.trim()).filter(Boolean)) {
        newItems.push({
          id: crypto.randomUUID(),
          name: part,
          menge: '',
          kategorie: 'Sonstiges',
          erledigt: false,
          tag: wish.tag,
          slot: wish.slot,
          gericht: meal?.gericht,
        })
      }
    }
    if (newItems.length > 0) {
      await onShoppingListChange([...shoppingList, ...newItems])
    }
    const processedIds = new Set(nachtragsIds)
    await onWishesChange(wishes.filter(w => !processedIds.has(w.id)))
    setNachtragsIds([])
    setSaving(false)
  }

  async function confirmNachtragsAlternativen() {
    setSaving(true)
    const nachtragsAltWishes = wishes.filter((w): w is Extract<Wish, { type: 'alternative' }> & { postConfirm: true } => !!(w.postConfirm && w.type === 'alternative'))
    let finalPlan = [...weekPlan]
    const newMeals: Record<string, Rezept> = {}
    // Track old→new dish changes per tag+slot for shopping list update
    const dishChanges: { tag: string; slot: WochenSlot; oldGericht: string; newGericht: string }[] = []
    await Promise.all(nachtragsAltIds.map(async (wishId) => {
      const wish = wishes.find(w => w.id === wishId)
      if (!wish || wish.type !== 'alternative') return
      const oldEntry = weekPlan.find(e => e.tag === wish.tag && e.slot === wish.slot)
      if (oldEntry && oldEntry.gericht !== wish.dishName) {
        dishChanges.push({ tag: wish.tag, slot: wish.slot as WochenSlot, oldGericht: oldEntry.gericht, newGericht: wish.dishName })
      }
      finalPlan = finalPlan.map(e =>
        e.tag === wish.tag && e.slot === wish.slot
          ? { ...e, gericht: wish.dishName, emoji: wish.emoji }
          : e
      )
      if (!getMeal(mealsData, wish.tag ?? '', wish.slot ?? 'Mittag', wish.dishName)) {
        const rezept = await getRecipeForDish(wish.dishName, wish.emoji, getFreezerListString(freezerItems), getPantryListString(pantryItems), familyPrompt, undefined, undefined, undefined, rezeptbuchEntries)
        if (rezept) {
          newMeals[wish.dishName] = rezept
          if (wish.tag && wish.slot) newMeals[mealsKey(wish.tag, wish.slot)] = { ...rezept, fuerGericht: wish.dishName }
        }
      }
    }))
    const processedIds = new Set(nachtragsAltWishes.map(w => w.id))
    const newWishes = wishes.filter(w => !processedIds.has(w.id))
    await onWeekPlanAndWishesChange(finalPlan, migrateMealsDataAddSlotKeys(finalPlan, { ...mealsData, ...newMeals }), newWishes)
    // Update shopping list: remove old dish items, add new dish items
    if (dishChanges.length > 0) {
      const allMeals = { ...mealsData, ...newMeals }
      let newList = shoppingList
      for (const { tag, slot, oldGericht, newGericht } of dishChanges) {
        const { list: afterRemove } = removeShoppingItemsForDish(newList, tag, slot, oldGericht, false)
        newList = afterRemove
        const newEntry = finalPlan.find(e => e.tag === tag && e.slot === slot)
        const newRezept = allMeals[newGericht] ?? allMeals[mealsKey(tag, slot)]
        if (newEntry && newRezept) {
          newList = [...newList, ...generateItemsForEntry(newEntry, { [newGericht]: newRezept })]
        }
      }
      await onShoppingListChange(newList)
    }
    setNachtragsAltIds([])
    setSaving(false)
  }

  async function handleEinfrieren(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    const key = `${tag}-${slot}`
    const portionen = restPortionen[key] ?? 1
    const datum = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })
    const item = await addFreezerItem({
      typ: 'fertig',
      emoji: entry.emoji,
      name: entry.gericht,
      menge: `${portionen} Portion${portionen !== 1 ? 'en' : ''}`,
      datum,
      ampel: 'green',
    })
    if (item) onFreezerChange([...freezerItems, item])
    setKochPanelKey(null)
  }

  async function handleMorgenEinplanen(tag: string, slot: WochenSlot, entry: WeekPlanEntry) {
    const key = `${tag}-${slot}`
    const tagIdx = WOCHENTAGE.indexOf(tag)
    const nextTag = WOCHENTAGE[tagIdx + 1]
    if (nextTag) {
      const neuerSlot: WochenSlot = hasMittag(nextTag) ? 'Mittag' : 'Abend'
      const resteEntry: WeekPlanEntry = {
        tag: nextTag, slot: neuerSlot, emoji: entry.emoji,
        gericht: `Reste: ${entry.gericht}`, minuten: 10, quelle: 'kuehlschrank', chef: entry.chef,
      }
      const ohneAlten = weekPlan.filter(e => !(e.tag === nextTag && e.slot === neuerSlot))
      await onWeekPlanChange([...ohneAlten, resteEntry], mealsData)
    }
    setKochPanelKey(null)
    setRestPortionen(prev => { const n = { ...prev }; delete n[key]; return n })
  }

  function toggleKochPanel(key: string) {
    setKochPanelKey(prev => prev === key ? null : key)
  }


  function renderNewSlotPicker(tag: string, slot: WochenSlot) {
    const gKey = `${tag}-${slot}`
    const isOpen = gerichtEditKey === gKey
    const stockItems = [...freezerItems, ...pantryItems]
    return (
      <div key={slot} style={{ borderTop: '1px solid #f0f0f0' }}>
        <button
          onClick={() => { if (isOpen) { setGerichtEditKey(null); setMealSubMode(null) } else { setGerichtEditKey(gKey); setMealSubMode(null) } }}
          style={{ width: '100%', padding: '10px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 12, color: isOpen ? '#1D9E75' : '#92400E', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 }}
        >
          <SlotPill slot={slot} />
          <span>{isOpen ? '× Abbrechen' : '+ Gericht wählen'}</span>
        </button>
        {isOpen && (
          <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
            <div style={{ display: 'flex', gap: 4 }}>
              <button onClick={() => replanSlot(tag, slot)} disabled={slotLoading !== null || dayLoading !== null}
                style={{ flex: 1, padding: '6px 4px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: (slotLoading !== null || dayLoading !== null) ? 'default' : 'pointer', fontSize: 11, color: slotLoading === gKey ? '#085041' : '#555', opacity: (slotLoading !== null && slotLoading !== gKey) ? 0.4 : 1 }}>
                {slotLoading === gKey ? '⏳…' : '↺ Rémy'}
              </button>
              <button onClick={() => { if (mealSubMode === 'manual') setMealSubMode(null); else { setMealSubMode('manual'); setManualDishInput('') } }}
                style={{ flex: 1, padding: '6px 4px', border: `1px solid ${mealSubMode === 'manual' ? '#1D9E75' : '#ddd'}`, borderRadius: 8, background: mealSubMode === 'manual' ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: mealSubMode === 'manual' ? '#0F6E56' : '#555' }}>
                ✏️ Eigenes
              </button>
              <button onClick={() => setMealSubMode(prev => prev === 'pantry' ? null : 'pantry')}
                style={{ flex: 1, padding: '6px 4px', border: `1px solid ${mealSubMode === 'pantry' ? '#1D9E75' : '#ddd'}`, borderRadius: 8, background: mealSubMode === 'pantry' ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: mealSubMode === 'pantry' ? '#0F6E56' : '#555' }}>
                ❄️ Vorrat
              </button>
              <button onClick={() => setRezeptbuchSelect({
                tag, slot: slot as 'Mittag' | 'Abend',
                applyFn: (sel) => {
                  const newEntry = { tag, slot, gericht: sel.gericht, emoji: sel.emoji, quelle: 'rezeptbuch' as const, chef: wochenchef, minuten: sel.minuten }
                  void onWeekPlanChange([...weekPlan, newEntry], { ...mealsData, [sel.gericht]: sel.rezept, [mealsKey(tag, slot as 'Mittag' | 'Abend')]: sel.rezept })
                  closeMealPanel()
                },
              })}
                style={{ flex: 1, padding: '6px 4px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: 'pointer', fontSize: 11, color: '#555' }}>
                📖 Aus Rezepten
              </button>
            </div>
            {mealSubMode === 'manual' && (
              <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                <input type="text" value={manualDishInput} onChange={ev => setManualDishInput(ev.target.value)}
                  onKeyDown={ev => ev.key === 'Enter' && !!manualDishInput.trim() && applyNewManualDish(tag, slot, manualDishInput)}
                  placeholder="z.B. Lasagne mit Rinderhack…" autoFocus
                  style={{ flex: 1, fontSize: 12, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 6, outline: 'none' }} />
                <button onClick={() => applyNewManualDish(tag, slot, manualDishInput)} disabled={!manualDishInput.trim()}
                  style={{ padding: '6px 12px', border: 'none', borderRadius: 6, background: '#1D9E75', color: 'white', fontSize: 12, fontWeight: 600, cursor: manualDishInput.trim() ? 'pointer' : 'default', opacity: manualDishInput.trim() ? 1 : 0.4 }}>✓</button>
              </div>
            )}
            {mealSubMode === 'pantry' && (stockItems.length === 0
              ? <div style={{ fontSize: 11, color: '#bbb', textAlign: 'center', padding: '4px 0', marginTop: 4 }}>Nichts im Vorrat</div>
              : <div style={{ maxHeight: 120, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>
                  {stockItems.map(item => (
                    <button key={item.id} onClick={() => applyNewStockItem(tag, slot, item.name, item.emoji)}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', border: '1px solid #eee', borderRadius: 6, background: 'white', cursor: 'pointer', textAlign: 'left' }}>
                      <span style={{ fontSize: 14 }}>{item.emoji}</span>
                      <span style={{ flex: 1, fontSize: 12, color: '#333' }}>{item.name}</span>
                      <span style={{ fontSize: 10, color: '#bbb' }}>{item.menge}</span>
                    </button>
                  ))}
                </div>
            )}
          </div>
        )}
      </div>
    )
  }

  function renderPlanSettingsButtons(fromView: 'home' | 'week') {
    return (
      <div style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            onClick={() => { setRestoreView(fromView); setView('attendance') }}
            style={{ padding: '5px 11px', borderRadius: 20, border: '1px solid #ddd', background: '#f9fafb', fontSize: 11, color: '#555', cursor: 'pointer', fontWeight: 500 }}
          >
            👥 Anwesenheit
          </button>
        </div>
      </div>
    )
  }

  const restzutatenOverlay = restzutatenDialog ? (
    <div style={{ position: 'fixed', inset: 0, zIndex: 300, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
      <div style={{ flex: 1, background: 'rgba(0,0,0,0.4)' }} onClick={() => void skipRestzutaten()} />
      <div style={{ background: 'white', borderRadius: '16px 16px 0 0', padding: '18px 16px 28px', maxHeight: '80vh', overflowY: 'auto' }}>
        <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>🥡 Übrige Zutaten verwerten?</div>
        <div style={{ fontSize: 12, color: '#888', marginBottom: 14 }}>Diese Zutaten wurden bereits eingekauft. Möchtest du sie in den Vorrat legen?</div>
        {restzutatenDialog.items.map((r, idx) => (
          <div key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 8, padding: '8px 10px', background: r.checked ? '#F0FAF5' : '#f9f9f9', borderRadius: 8, border: `1px solid ${r.checked ? '#B2DFCC' : '#eee'}` }}>
            <input type="checkbox" checked={r.checked} onChange={() => setRestzutatenDialog(d => d ? { ...d, items: d.items.map((it, i) => i === idx ? { ...it, checked: !it.checked } : it) } : null)} style={{ width: 16, height: 16, marginTop: 2, cursor: 'pointer', flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 500 }}>{r.item.name}</div>
              {r.item.menge && <div style={{ fontSize: 11, color: '#888' }}>{r.item.menge}</div>}
            </div>
            {r.checked && r.isMeatOrFish && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#1D6FCA', cursor: 'pointer', flexShrink: 0 }}>
                <input type="checkbox" checked={r.zuGefriertruhe} onChange={() => setRestzutatenDialog(d => d ? { ...d, items: d.items.map((it, i) => i === idx ? { ...it, zuGefriertruhe: !it.zuGefriertruhe } : it) } : null)} />
                ❄️ Gefriertruhe
              </label>
            )}
          </div>
        ))}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button onClick={() => void confirmRestzutaten()} style={{ flex: 2, padding: '12px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>✓ In Vorrat legen</button>
          <button onClick={() => void skipRestzutaten()} style={{ flex: 1, padding: '12px', background: 'white', border: '1px solid #ddd', borderRadius: 10, fontSize: 13, color: '#555', cursor: 'pointer' }}>Überspringen</button>
        </div>
      </div>
    </div>
  ) : null


  // ── Attendance view ────────────────────────────────────────────────────────
  if (view === 'attendance') {
    const confirmedCount = attendanceConfirmed.filter(c => allChefIds.includes(c)).length
    const displayDays = planWE ? WOCHENTAGE : WOCHENTAGE.slice(0, 5)

    return (
      <div className="screen active">
        <div className="topbar">
          <button className="back" onClick={() => { setView(restoreView); onAttendanceBack?.() }}>‹</button>
          <h1>👥 Wer ist wann da?</h1>
        </div>
        <div className="content">
          {(members.length ? members : DEFAULT_MEMBERS).map(member => {
            const chef = member.id as Chef
            const isMine = chef === currentUser
            const isConfirmed = attendanceConfirmed.includes(chef)
            const canEdit = isMine && !isConfirmed
            const cc = CFG[chef] ?? Object.values(CFG)[0]
            return (
              <div key={chef} style={{ borderRadius: 12, border: `1px solid ${isMine ? '#B2DFCC' : '#e5e7eb'}`, marginBottom: 14, overflow: 'hidden' }}>
                <div style={{ padding: '8px 12px', background: isMine ? '#F0FAF5' : '#f9fafb', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center' }}>
                  <span style={{ flex: 1, fontSize: 12, fontWeight: 700, color: cc.c }}>{member.name}{isMine ? ' · du' : ''}</span>
                  {isConfirmed
                    ? <span style={{ fontSize: 10, color: '#1D9E75', fontWeight: 700 }}>✓ bestätigt</span>
                    : <span style={{ fontSize: 10, color: '#aaa' }}>ausstehend</span>
                  }
                </div>
                <div style={{ padding: '8px 12px', overflowX: 'auto' }}>
                  <div style={{ display: 'flex', gap: 4, minWidth: 'max-content' }}>
                    <div style={{ width: 20, flexShrink: 0 }}>
                      <div style={{ height: 14 }} />
                      <div style={{ height: 26, lineHeight: '26px', fontSize: 10, color: '#aaa', textAlign: 'center' }}>☀</div>
                      <div style={{ height: 26, lineHeight: '26px', fontSize: 10, color: '#aaa', textAlign: 'center' }}>🌙</div>
                    </div>
                    {displayDays.map(tag => {
                      const mitOn = getSlotAnwesend(tag, 'Mittag').includes(chef)
                      const abdOn = getSlotAnwesend(tag, 'Abend').includes(chef)
                      const mittagslos = mittagsloseTage.includes(tag)
                      return (
                        <div key={tag} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                          <span style={{ fontSize: 9, color: '#bbb', height: 14, lineHeight: '14px', textAlign: 'center' }}>{tag.slice(0, 2)}</span>
                          {mittagslos
                            ? <div style={{ width: 26, height: 26 }} />
                            : <button
                                onClick={() => canEdit && toggleSlotAttendance(tag, 'Mittag', chef)}
                                disabled={!canEdit}
                                style={{ width: 26, height: 26, borderRadius: 5, border: `1px solid ${mitOn ? cc.c : '#ddd'}`, background: mitOn ? cc.bg : 'white', cursor: canEdit ? 'pointer' : 'default', fontSize: 9, color: mitOn ? cc.c : 'transparent', fontWeight: 700, opacity: canEdit ? 1 : 0.4 }}
                              >✓</button>
                          }
                          <button
                            onClick={() => canEdit && toggleSlotAttendance(tag, 'Abend', chef)}
                            disabled={!canEdit}
                            style={{ width: 26, height: 26, borderRadius: 5, border: `1px solid ${abdOn ? cc.c : '#ddd'}`, background: abdOn ? cc.bg : 'white', cursor: canEdit ? 'pointer' : 'default', fontSize: 9, color: abdOn ? cc.c : 'transparent', fontWeight: 700, opacity: canEdit ? 1 : 0.4 }}
                          >✓</button>
                        </div>
                      )
                    })}
                  </div>
                  {isMine && (
                    <button
                      onClick={() => {
                        if (isConfirmed) {
                          // De-confirm so user can re-edit and then re-confirm
                          onAttendanceConfirmedChange(attendanceConfirmed.filter(c => c !== chef))
                        } else {
                          onAttendanceConfirmedChange([...attendanceConfirmed, chef])
                        }
                      }}
                      style={{ marginTop: 10, width: '100%', padding: '7px', border: 'none', borderRadius: 7, background: isConfirmed ? '#E1F5EE' : '#1D9E75', color: isConfirmed ? '#0F6E56' : 'white', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
                    >
                      {isConfirmed ? '✏️ Anwesenheit neu eintragen' : 'Meine Anwesenheit bestätigen'}
                    </button>
                  )}
                  {!isMine && !canEdit && (
                    <div style={{ marginTop: 6, fontSize: 10, color: '#bbb', textAlign: 'center' }}>
                      Nur {member.name} kann das ändern
                    </div>
                  )}
                </div>
              </div>
            )
          })}

          <div style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 14, overflow: 'hidden' }}>
            <div style={{ padding: '8px 12px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0' }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: '#888' }}>🧑‍🤝‍🧑 Gäste zum Essen</span>
            </div>
            <div style={{ padding: '8px 12px', overflowX: 'auto' }}>
              <div style={{ display: 'flex', gap: 4, minWidth: 'max-content' }}>
                <div style={{ width: 20, flexShrink: 0 }} />
                {displayDays.map(tag => {
                  const dayAtt = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
                  const g = (dayAtt?.gaeste as number | undefined) ?? 0
                  const canEdit = currentUser === wochenchef
                  return (
                    <div key={tag} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0, width: 26 }}>
                      <span style={{ fontSize: 9, color: '#bbb', height: 14, lineHeight: '14px' }}>{tag.slice(0, 2)}</span>
                      <button
                        onClick={() => canEdit && changeGaeste(tag, 1)}
                        disabled={!canEdit}
                        style={{ width: 26, height: 18, borderRadius: '4px 4px 0 0', border: '1px solid #ddd', borderBottom: 'none', background: canEdit ? 'white' : '#f9f9f9', cursor: canEdit ? 'pointer' : 'default', fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: canEdit ? 1 : 0.4 }}
                      >+</button>
                      <span style={{ fontSize: 12, fontWeight: 700, width: 26, textAlign: 'center', color: g > 0 ? '#1D9E75' : '#ccc', border: '1px solid #ddd', borderTop: 'none', borderBottom: 'none', lineHeight: '16px', display: 'block' }}>{g}</span>
                      <button
                        onClick={() => canEdit && g > 0 && changeGaeste(tag, -1)}
                        disabled={!canEdit || g === 0}
                        style={{ width: 26, height: 18, borderRadius: '0 0 4px 4px', border: '1px solid #ddd', borderTop: 'none', background: canEdit ? 'white' : '#f9f9f9', cursor: canEdit && g > 0 ? 'pointer' : 'default', fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: canEdit && g > 0 ? 1 : 0.3 }}
                      >−</button>
                    </div>
                  )
                })}
              </div>
              {currentUser !== wochenchef && wochenchef && (
                <div style={{ marginTop: 6, fontSize: 10, color: '#bbb', textAlign: 'center' }}>
                  Nur {members.find(m => m.id === wochenchef)?.name ?? wochenchef} (Wochenchef) kann Gäste eintragen
                </div>
              )}
            </div>
          </div>

          <div style={{ textAlign: 'center', padding: '8px 0 4px', fontSize: 12, fontWeight: 500, color: confirmedCount < allChefIds.length ? '#92400E' : '#0F6E56' }}>
            {confirmedCount < allChefIds.length ? '⚠️' : '✅'} {confirmedCount} von {allChefIds.length} bestätigt
          </div>

        </div>
      </div>
    )
  }

  // ── Plan view ─────────────────────────────────────────────────────────────
  if (view === 'plan') {
    return (
      <div ref={planViewRef} className="screen active" style={{ position: 'relative' }}>
        {rezeptbuchSelect && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 150, background: 'white', display: 'flex', flexDirection: 'column' }}>
            <RezeptbuchScreen
              entries={rezeptbuchEntries}
              currentUser={currentUser}
              canEditSettings={canEditSettings}
              members={members}
              mealsData={mealsData}
              weekPlan={weekPlan}
              weekStart={weekStart ?? null}
              attendance={attendance}
              onBack={() => setRezeptbuchSelect(null)}
              onMarkGekocht={onMarkGekocht ?? (() => {})}
              selectionSlot={rezeptbuchSelect}
              onSelect={(sel) => { rezeptbuchSelect.applyFn(sel); setRezeptbuchSelect(null) }}
            />
          </div>
        )}
        {selectedMealName && (
          <RecipeModal name={selectedMealName} rezept={selectedRezept(selectedMealName)} loading={recipeLoading === selectedMealName} errorReason={recipeLoading !== selectedMealName ? recipeErrorReason : null} onRetry={recipeContext ? (() => { const { tag: rt, slot: rs, source: rsrc, emoji: re } = recipeContext; if (rsrc === 'current') void openRecipe(selectedMealName, re, rt, rs as WochenSlot); else if (rsrc === 'pending') void openPendingPlanRecipe(selectedMealName, re, rt, rs as WochenSlot); else if (rsrc === 'nwPending') void openNwPendingRecipe(selectedMealName, re, rt, rs as WochenSlot); else if (rsrc === 'nwSaved') void openNwSavedRecipe(selectedMealName, re, rt, rs as WochenSlot) }) : undefined} onClose={() => { setSelectedMealName(null); setRecipeContext(null); setRecipeErrorReason(null); setAdjustAllergieHinweise([]); setAfterAdjustMealName(null); setRecipeSourceNote(null) }} canRewrite={currentUser === wochenchef || canEditSettings} onRewrite={rewriteRecipe} onAdjust={handleAdjustRecipe} allergieHinweise={adjustAllergieHinweise} offeneAllergene={getRecipeAllergenWarnings(selectedRezept(selectedMealName) ?? undefined)} onSaveToBook={onSaveToBook ? (r) => { void handleSaveToBook(r) } : undefined} savedToBook={savedToBookName === selectedMealName} saveToBookLoading={saveToBookLoading} showSaveAfterAdjust={afterAdjustMealName === selectedMealName && recipeLoading !== selectedMealName} alreadyInBook={rezeptbuchEntries.some(e => e.rezept.name.toLowerCase().trim() === selectedMealName.toLowerCase().trim())} onSaveAfterAdjust={() => { const _r = selectedRezept(selectedMealName); if (_r) void handleSaveToBook(_r); setAfterAdjustMealName(null) }} onDismissAfterAdjust={() => setAfterAdjustMealName(null)} recipeSourceNote={recipeSourceNote} />
        )}
        {restzutatenOverlay}
        <div className="topbar">
          {planState !== 'loading' && (
            <button className="back" onClick={() => setView(weekPlan.length > 0 ? 'home' : 'home')}>‹</button>
          )}
          <h1>🐀 Wochenplan</h1>
        </div>
        <div className="content">

          {planState === 'loading' && (
            <div style={{ textAlign: 'center', padding: '48px 24px 40px' }}>
              <div style={{ fontSize: 48, marginBottom: 14 }}>🍲</div>
              <div style={{ fontSize: 16, fontWeight: 700, color: '#085041', marginBottom: 6 }}>Rémy plant für dich…</div>
              <div style={{ fontSize: 13, color: '#555', marginBottom: 20, minHeight: 22 }}>{planStep}</div>
              <div style={{ background: '#e5e7eb', borderRadius: 999, height: 8, overflow: 'hidden', margin: '0 8px 8px' }}>
                <div style={{
                  background: 'linear-gradient(90deg, #1D9E75, #25c691)',
                  height: '100%',
                  borderRadius: 999,
                  width: `${planProgress}%`,
                  transition: 'width 0.12s ease-out',
                }} />
              </div>
              <div style={{ fontSize: 11, color: '#bbb' }}>{Math.round(planProgress)} %</div>
            </div>
          )}

          {planState === 'results' && (
            <>
              <div style={{ fontSize: 13, fontWeight: 600, color: '#085041', marginBottom: 4 }}>
                ✅ Rémy hat geplant
              </div>
              {slotLoading ? (
                <div style={{ fontSize: 11, color: '#085041', background: '#F0FAF5', border: '1px solid #B2DFCC', borderRadius: 8, padding: '7px 12px', marginBottom: 14 }}>
                  🐀 Rémy schlägt {slotLoading.replace(/-(?:Mittag|Abend)$/, '')} {slotLoading.endsWith('Mittag') ? '☀️ Mittag' : '🌙 Abend'} neu vor… andere ↺ kurz warten
                </div>
              ) : (
                <div style={{ fontSize: 11, color: '#bbb', marginBottom: 14 }}>↺ antippen zum Ändern · ↔ zum Tauschen · Typ-Knopf zum Umschalten</div>
              )}
              {WOCHENTAGE.filter(t => pendingPlan.some(e => e.tag === t)).map(tag => (
                <div key={tag} style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 14, overflow: 'hidden' }}>
                  <div style={{ padding: '8px 12px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0' }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: '#aaa', textTransform: 'uppercase', letterSpacing: '.5px' }}>
                      {tag}<span style={{ textTransform: 'none', fontWeight: 400, letterSpacing: 0, color: '#bbb' }}>, {getTagDate(weekMonday, tag)}</span>
                    </span>
                  </div>
                  {dayLoading === tag && (
                    <div style={{ padding: '10px 12px', fontSize: 12, color: '#aaa' }}>🐀 Rémy schlägt vor…</div>
                  )}
                  {dayLoading !== tag && (['Mittag', 'Abend'] as const).map(slot => {
                    const e = getSlot(pendingPlan, tag, slot)
                    if (!e) return null
                    const key = `${tag}-${slot}`
                    const isPendingSwapSource = pendingSwapSource?.tag === tag && pendingSwapSource?.slot === slot
                    const isPendingSwapMode = !!pendingSwapSource
                    const isEditing = editMealKey === key && !isPendingSwapMode
                    const isAttendanceEdit = attendanceEditKey === key && !isPendingSwapMode
                    const slotAnwesend = getSlotAnwesend(tag, slot)
                    const stockItems = [...freezerItems, ...pantryItems]
                    return (
                      <div key={slot} style={{ borderTop: '1px solid #f0f0f0', background: isPendingSwapSource ? '#E1F5EE' : isPendingSwapMode ? '#f9fff9' : 'transparent' }}>
                        <div style={{ padding: '8px 12px 3px', display: 'flex', alignItems: 'center', gap: 6 }}>
                          <SlotPill slot={slot} />
                          <span
                            onClick={() => !isPendingSwapMode && toggleEditMeal(key)}
                            style={{ fontSize: 11, color: '#555', cursor: !isPendingSwapMode ? 'pointer' : 'default', textDecoration: !isPendingSwapMode ? 'underline' : 'none', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
                          >{personNames[e.chef]}</span>
                          <span style={{ fontSize: 10, color: '#ddd' }}>·</span>
                          <span
                            onClick={() => !isPendingSwapMode && setAttendanceEditKey(isAttendanceEdit ? null : key)}
                            style={{ fontSize: 11, color: '#555', cursor: !isPendingSwapMode ? 'pointer' : 'default', textDecoration: !isPendingSwapMode ? 'underline' : 'none', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
                          >Essen: {slotEssenLabel(tag, slot)}</span>
                          {!isPendingSwapMode && (
                            <button onClick={() => handlePendingSwapStart(tag, slot, e)}
                              style={{ marginLeft: 'auto', fontSize: 10, color: '#555', background: 'none', border: '1px solid #ddd', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', lineHeight: 1.4 }}>↔</button>
                          )}
                          {isPendingSwapSource && (
                            <button onClick={handlePendingSwapCancel} style={{ marginLeft: 'auto', fontSize: 10, color: '#B91C1C', fontWeight: 700, background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px' }}>✕ Abbrechen</button>
                          )}
                          {isPendingSwapMode && !isPendingSwapSource && (
                            <button onClick={() => swapPendingSlots(tag, slot)}
                              style={{ marginLeft: 'auto', fontSize: 10, color: '#1D9E75', background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', fontWeight: 700 }}>↔ Hier tauschen</button>
                          )}
                        </div>
                        {isAttendanceEdit && (
                          <div style={{ padding: '6px 12px 8px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, background: '#f9f9f9', borderTop: '1px solid #f0f0f0' }}>
                            <span style={{ fontSize: 11, color: '#888', width: '100%' }}>Wer isst mit?</span>
                            {allChefIds.map(c => {
                              const on = slotAnwesend.includes(c)
                              const cc = CFG[c] ?? Object.values(CFG)[0]
                              return (
                                <button key={c} onClick={() => toggleSlotAttendance(tag, slot, c)}
                                  style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${on ? cc.c : '#ddd'}`, background: on ? cc.bg : 'white', color: on ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
                                >{personNames[c] ?? c}</button>
                              )
                            })}
                            {(() => {
                              const g = attendance.find(a => a.tag === tag)?.gaeste ?? 0
                              return (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                  <span style={{ fontSize: 11, color: '#888' }}>Gäste:</span>
                                  <button onClick={() => changeGaeste(tag, -1)} disabled={g === 0} style={{ width: 22, height: 22, borderRadius: 6, border: '1px solid #ddd', background: 'white', fontSize: 14, cursor: g > 0 ? 'pointer' : 'default', opacity: g > 0 ? 1 : 0.4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>−</button>
                                  <span style={{ fontSize: 12, minWidth: 16, textAlign: 'center', fontWeight: 600 }}>{g}</span>
                                  <button onClick={() => changeGaeste(tag, 1)} style={{ width: 22, height: 22, borderRadius: 6, border: '1px solid #ddd', background: 'white', fontSize: 14, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>+</button>
                                </div>
                              )
                            })()}
                            <button onClick={() => setAttendanceEditKey(null)} style={{ marginLeft: 'auto', padding: '4px 10px', border: '1px solid #ddd', borderRadius: 8, background: 'white', color: '#888', fontSize: 11, cursor: 'pointer' }}>Fertig</button>
                          </div>
                        )}
                        <div style={{ padding: '3px 12px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 18 }}>{e.emoji}</span>
                          <div onClick={() => openPendingPlanRecipe(e.gericht, e.emoji, e.tag, e.slot)} style={{ flex: 1, cursor: 'pointer' }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: '#111', display: 'flex', alignItems: 'center', gap: 4 }}>
                              {e.gericht}<span style={{ fontSize: 10, color: '#bbb' }}>›</span>
                              {e.mahlzeitTyp === 'leicht' && <span style={{ fontSize: 9, background: '#EEF2FF', color: '#4338CA', borderRadius: 4, padding: '1px 5px', fontWeight: 600 }}>leicht</span>}
                              {getRecipeAllergenWarnings(pendingPlanMeals[e.gericht]).length > 0 && (
                                <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, borderRadius: '50%', background: '#EF4444', color: 'white', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>!</span>
                              )}
                              {(() => { const w = getErnährungsWarnung(e, pendingPlan); return w ? <span style={{ fontSize: 9, background: '#FEF3C7', color: '#D97706', borderRadius: 4, padding: '1px 5px', fontWeight: 600, flexShrink: 0 }}>{w}</span> : null })()}
                            </div>
                            {(() => {
                              const rezept = pendingPlanMeals[e.gericht]
                              const ersetzt = getErsetzteFromZutaten(rezept?.zutaten, normalizeEigenesEssen(e.eigenesEssen))
                              const warnings = getRecipeAllergenWarnings(rezept)
                              const eKey = `pending-${e.tag}-${e.slot}`
                              const isExp = expandedAllergenKeys.has(eKey)
                              return (
                                <>
                                  {warnings.length > 0 && (
                                    <div style={{ fontSize: 10, color: '#991B1B', marginTop: 1 }}>⚠️ ungelöst: {warnings.join(' · ')}</div>
                                  )}
                                  {ersetzt.length > 0 && (
                                    <div style={{ marginTop: 1 }}>
                                      <span role="button" onClick={ev => { ev.stopPropagation(); setExpandedAllergenKeys(prev => { const n = new Set(prev); if (n.has(eKey)) n.delete(eKey); else n.add(eKey); return n }) }} style={{ fontSize: 10, color: '#D97706', cursor: 'pointer' }}>
                                        🔸 angepasst für {extractPersonNames(ersetzt)} {isExp ? '▾' : '▸'}
                                      </span>
                                      {isExp && <div style={{ fontSize: 10, color: '#888', marginTop: 1 }}>{formatErsetzteZutatenKurz(ersetzt)}</div>}
                                    </div>
                                  )}
                                </>
                              )
                            })()}
                            {(() => {
                              const ergs = wishes.filter((w): w is Extract<Wish, { type: 'ergaenzung' }> => w.type === 'ergaenzung' && w.tag === e.tag && w.slot === e.slot)
                              if (!ergs.length) return null
                              const txt = ergs.map(w => w.text).join(', ')
                              return <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>✏️ angepasst: {txt.length > 35 ? txt.slice(0, 35) + '…' : txt}</div>
                            })()}
                            <div style={{ fontSize: 11, color: '#aaa' }}>{e.minuten} min</div>
                          </div>
                          <button
                            onClick={() => { if (slotLoading === key || dayLoading !== null) return; toggleEditMeal(key) }}
                            style={{
                              width: 44, height: 44, flexShrink: 0,
                              border: 'none', borderRadius: 10,
                              background: isEditing ? '#F0FAF5' : 'transparent',
                              cursor: slotLoading === key || dayLoading !== null ? 'default' : 'pointer',
                              fontSize: 20,
                              color: slotLoading === key ? '#1D9E75' : isEditing ? '#1D9E75' : '#ccc',
                              display: 'flex', alignItems: 'center', justifyContent: 'center',
                            }}
                          >
                            {slotLoading === key ? '⏳' : '↺'}
                          </button>
                        </div>
                        {isEditing && (
                          <div style={{ background: '#f9f9f9', borderTop: '1px solid #eee', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ fontSize: 11, fontWeight: 600, color: '#aaa' }}>Koch ändern</div>
                            <ChefPicker current={e.chef} onSelect={chef => changePendingChef(tag, slot, chef)} personNames={personNames} members={members} />
                            <div style={{ fontSize: 11, fontWeight: 600, color: '#aaa', paddingTop: 4, borderTop: '1px solid #e5e5e5' }}>Gericht ändern</div>
                            {gerichtAendernPanel({
                              subMode: mealSubMode,
                              setSubMode: setMealSubMode,
                              textInput: manualDishInput,
                              setTextInput: setManualDishInput,
                              manualTyp: manualDishTyp,
                              setManualTyp: setManualDishTyp,
                              stockItems,
                              remyBusy: slotLoading === key,
                              anyBusy: false,
                              currentTyp: e.mahlzeitTyp as 'leicht' | 'normal' | undefined,
                              onRemy: () => replanPendingSlot(tag, slot),
                              onTypToggle: () => replanPendingSlot(tag, slot, e.mahlzeitTyp === 'leicht' ? 'normal' : 'leicht'),
                              onApplyManual: (name, typ?) => applyManualDish(tag, slot, name, typ),
                              bookConfirm: pendingBookConfirm,
                              rezeptbuchEntries,
                              eigenMembers: slotAnwesend.map(id => { const m = activeMembers.find(m => m.id === id); return { id, name: personNames[id] ?? id, allergien: m?.allergien ?? [] } }),
                              eigenNorm: normalizeEigenesEssen(e.eigenesEssen),
                              eigenSelectedPerson: mealEigenPerson,
                              setEigenSelectedPerson: setMealEigenPerson,
                              onApplyEigen: (personId, text) => applyPlanEigen(tag, slot, personId, text),
                              onClearEigen: (personId) => clearPlanEigen(tag, slot, personId),
                              onApplyStock: (name, emoji) => applyStockItem(tag, slot, name, emoji),
                              onApplyErgaenzung: (text) => {
                                void handleWishSubmit({ id: crypto.randomUUID(), person: currentUser!, tag, slot, type: 'ergaenzung', text, postConfirm: false })
                                setMealSubMode(null); setManualDishInput('')
                                setMealErgSaved(true); setTimeout(() => setMealErgSaved(false), 2500)
                              },
                              flash: mealErgSaved,
                              onOpenRezeptbuch: () => setRezeptbuchSelect({
                                tag, slot: slot as 'Mittag' | 'Abend',
                                applyFn: (sel) => {
                                  const bookRezept = { ...sel.rezept, quelle: 'rezeptbuch' as string }
                                  setPendingPlan(prev => prev.map(p => p.tag === tag && p.slot === slot ? { ...p, gericht: sel.gericht, emoji: sel.emoji, minuten: sel.minuten, quelle: 'rezeptbuch' } : p))
                                  setPendingPlanMeals(prev => ({ ...prev, [sel.gericht]: bookRezept, [mealsKey(tag, slot as 'Mittag' | 'Abend')]: { ...bookRezept, fuerGericht: sel.gericht } }))
                                  closeMealPanel()
                                },
                              }),
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ))}
              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                <button className="btn primary" onClick={festmachenPlan} disabled={saving}>
                  {saving ? '⏳ Speichern…' : '✅ Plan festmachen'}
                </button>
                <button
                  className="btn"
                  onClick={() => { closeMealPanel(); void startPlanning() }}
                  style={{ width: 'auto', padding: '13px 14px', fontSize: 12 }}
                >
                  ↺ Gesamte Woche neu planen
                </button>
              </div>
            </>
          )}

        </div>
      </div>
    )
  }

  // ── Week view ─────────────────────────────────────────────────────────────
  if (view === 'week') {
    return (
      <div className="screen active" style={{ position: 'relative' }}>
        {rezeptbuchSelect && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 150, background: 'white', display: 'flex', flexDirection: 'column' }}>
            <RezeptbuchScreen
              entries={rezeptbuchEntries}
              currentUser={currentUser}
              canEditSettings={canEditSettings}
              members={members}
              mealsData={mealsData}
              weekPlan={weekPlan}
              weekStart={weekStart ?? null}
              attendance={attendance}
              onBack={() => setRezeptbuchSelect(null)}
              onMarkGekocht={onMarkGekocht ?? (() => {})}
              selectionSlot={rezeptbuchSelect}
              onSelect={(sel) => { rezeptbuchSelect.applyFn(sel); setRezeptbuchSelect(null) }}
            />
          </div>
        )}
        {saveFeedback && (
          <div style={{ position: 'fixed', bottom: 60, left: 0, right: 0, zIndex: 300, background: '#FEF2F2', padding: '8px 16px', textAlign: 'center', fontSize: 12, color: '#991B1B', borderTop: '1px solid #FECACA' }}>
            ⚠️ {saveFeedback}
          </div>
        )}
        {selectedMealName && (
          <RecipeModal name={selectedMealName} rezept={selectedRezept(selectedMealName)} loading={recipeLoading === selectedMealName} errorReason={recipeLoading !== selectedMealName ? recipeErrorReason : null} onRetry={recipeContext ? (() => { const { tag: rt, slot: rs, source: rsrc, emoji: re } = recipeContext; if (rsrc === 'current') void openRecipe(selectedMealName, re, rt, rs as WochenSlot); else if (rsrc === 'pending') void openPendingPlanRecipe(selectedMealName, re, rt, rs as WochenSlot); else if (rsrc === 'nwPending') void openNwPendingRecipe(selectedMealName, re, rt, rs as WochenSlot); else if (rsrc === 'nwSaved') void openNwSavedRecipe(selectedMealName, re, rt, rs as WochenSlot) }) : undefined} onClose={() => { setSelectedMealName(null); setRecipeContext(null); setRecipeErrorReason(null); setAdjustAllergieHinweise([]); setAfterAdjustMealName(null); setRecipeSourceNote(null) }} canRewrite={currentUser === wochenchef || canEditSettings} onRewrite={rewriteRecipe} onAdjust={handleAdjustRecipe} allergieHinweise={adjustAllergieHinweise} offeneAllergene={getRecipeAllergenWarnings(selectedRezept(selectedMealName) ?? undefined)} onSaveToBook={onSaveToBook ? (r) => { void handleSaveToBook(r) } : undefined} savedToBook={savedToBookName === selectedMealName} saveToBookLoading={saveToBookLoading} showSaveAfterAdjust={afterAdjustMealName === selectedMealName && recipeLoading !== selectedMealName} alreadyInBook={rezeptbuchEntries.some(e => e.rezept.name.toLowerCase().trim() === selectedMealName.toLowerCase().trim())} onSaveAfterAdjust={() => { const _r = selectedRezept(selectedMealName); if (_r) void handleSaveToBook(_r); setAfterAdjustMealName(null) }} onDismissAfterAdjust={() => setAfterAdjustMealName(null)} recipeSourceNote={recipeSourceNote} />
        )}
        {restzutatenOverlay}
        {swapTarget && swapSource && (() => {
          const { tag: t1, slot: s1, entry: e1 } = swapSource
          const { tag: t2, slot: s2, entry: e2 } = swapTarget
          const mbs = members.length ? members : DEFAULT_MEMBERS
          const pc1 = getPersonCountForSlot(t1, s1, attendance, mbs)
          const pc2 = getPersonCountForSlot(t2, s2, attendance, mbs)
          const anw1 = getSlotAnwesend(t1, s1)
          const anw2 = getSlotAnwesend(t2, s2)
          const chef1MissingAtSlot2 = !anw2.includes(e1.chef)
          const chef2MissingAtSlot1 = !anw1.includes(e2.chef)
          const rezept1 = getMeal(mealsData, t1, s1, e1.gericht)
          const rezept2 = getMeal(mealsData, t2, s2, e2.gericht)
          const allergie1 = rezept1 ? checkAllergiesForSwap(rezept1, t1, s1, t2, s2, mbs, attendance) : []
          const allergie2 = rezept2 ? checkAllergiesForSwap(rezept2, t2, s2, t1, s1, mbs, attendance) : []
          const fresh1 = rezept1 ? checkFreshnessWarning(rezept1, t1, t2) : false
          const fresh2 = rezept2 ? checkFreshnessWarning(rezept2, t2, t1) : false
          const canSwapDirectly = currentUser === wochenchef || canEditSettings
          const hasWarnings = chef1MissingAtSlot2 || chef2MissingAtSlot1 || allergie1.length > 0 || allergie2.length > 0 || fresh1 || fresh2 || pc1 !== pc2
          return (
            <div style={{ position: 'fixed', inset: 0, zIndex: 200, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
              <div style={{ flex: 1, background: 'rgba(0,0,0,0.35)' }} onClick={() => setSwapTarget(null)} />
              <div style={{ background: 'white', borderRadius: '16px 16px 0 0', padding: '18px 16px 28px', maxHeight: '80vh', overflowY: 'auto' }}>
                <div style={{ fontSize: 14, fontWeight: 700, textAlign: 'center', marginBottom: 14 }}>↔ Tauschen bestätigen</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14, background: '#f9f9f9', padding: '10px 12px', borderRadius: 10 }}>
                  <div style={{ flex: 1, textAlign: 'center' }}>
                    <div style={{ fontSize: 20 }}>{e1.emoji}</div>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#111' }}>{e1.gericht}</div>
                    <div style={{ fontSize: 10, color: '#888' }}>{t1} {s1 === 'Mittag' ? '☀️' : '🌙'} ({pc1} P.)</div>
                  </div>
                  <div style={{ fontSize: 18, color: '#1D9E75', fontWeight: 700 }}>↔</div>
                  <div style={{ flex: 1, textAlign: 'center' }}>
                    <div style={{ fontSize: 20 }}>{e2.emoji}</div>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#111' }}>{e2.gericht}</div>
                    <div style={{ fontSize: 10, color: '#888' }}>{t2} {s2 === 'Mittag' ? '☀️' : '🌙'} ({pc2} P.)</div>
                  </div>
                </div>
                {pc1 !== pc2 && <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 8, padding: '8px 10px', marginBottom: 8, fontSize: 11, color: '#1E40AF' }}>👥 Personenzahlen unterscheiden sich ({pc1} ↔ {pc2}) – Mengen werden automatisch umgerechnet</div>}
                {(allergie1.length > 0 || allergie2.length > 0) && (
                  <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#92400E', marginBottom: 4 }}>⚠️ Allergie-Hinweis</div>
                    {allergie1.map((w, i) => <div key={`a1-${i}`} style={{ fontSize: 11, color: '#92400E', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}><span>{w} bei {e1.gericht} → {t2}</span><button onClick={() => { handleSwapCancel(); setSelectedMealName(e1.gericht) }} style={{ fontSize: 10, color: '#92400E', background: 'none', border: '1px solid #FCD34D', borderRadius: 4, padding: '1px 5px', cursor: 'pointer', marginLeft: 6, whiteSpace: 'nowrap' }}>Rezept anpassen</button></div>)}
                    {allergie2.map((w, i) => <div key={`a2-${i}`} style={{ fontSize: 11, color: '#92400E', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}><span>{w} bei {e2.gericht} → {t1}</span><button onClick={() => { handleSwapCancel(); setSelectedMealName(e2.gericht) }} style={{ fontSize: 10, color: '#92400E', background: 'none', border: '1px solid #FCD34D', borderRadius: 4, padding: '1px 5px', cursor: 'pointer', marginLeft: 6, whiteSpace: 'nowrap' }}>Rezept anpassen</button></div>)}
                  </div>
                )}
                {(fresh1 || fresh2) && (
                  <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#92400E', marginBottom: 4 }}>❄️ Frische-Hinweis</div>
                    {fresh1 && <div style={{ fontSize: 11, color: '#92400E' }}>{e1.gericht} enthält empfindliche Zutaten – auf {t2} verschoben</div>}
                    {fresh2 && <div style={{ fontSize: 11, color: '#92400E' }}>{e2.gericht} enthält empfindliche Zutaten – auf {t1} verschoben</div>}
                  </div>
                )}
                {(chef1MissingAtSlot2 || chef2MissingAtSlot1) && (
                  <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#991B1B', marginBottom: 6 }}>👨‍🍳 Koch nicht anwesend</div>
                    {chef1MissingAtSlot2 && (
                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 4 }}>{personNames[e1.chef]} ist {t2} {s2 === 'Mittag' ? 'mittags' : 'abends'} nicht da:</div>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {mbs.filter(m => anw2.includes(m.id as Chef)).map(m => {
                            const cc = CFG[m.id] ?? Object.values(CFG)[0]
                            const active = (swapChef2 ?? e1.chef) === m.id
                            return <button key={m.id} onClick={() => setSwapChef2(m.id as Chef)} style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${active ? cc.c : '#ddd'}`, background: active ? cc.bg : 'white', color: active ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>{personNames[m.id] ?? m.id}</button>
                          })}
                        </div>
                      </div>
                    )}
                    {chef2MissingAtSlot1 && (
                      <div>
                        <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 4 }}>{personNames[e2.chef]} ist {t1} {s1 === 'Mittag' ? 'mittags' : 'abends'} nicht da:</div>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {mbs.filter(m => anw1.includes(m.id as Chef)).map(m => {
                            const cc = CFG[m.id] ?? Object.values(CFG)[0]
                            const active = (swapChef1 ?? e2.chef) === m.id
                            return <button key={m.id} onClick={() => setSwapChef1(m.id as Chef)} style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${active ? cc.c : '#ddd'}`, background: active ? cc.bg : 'white', color: active ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>{personNames[m.id] ?? m.id}</button>
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {!canSwapDirectly && <div style={{ fontSize: 11, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>⏳ Dein Tausch-Vorschlag geht als Antrag an {personNames[wochenchef]}.</div>}
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button onClick={() => void handleSwapConfirm()} disabled={swapSaving} style={{ flex: 1, padding: '11px 0', background: swapSaving ? '#aaa' : (hasWarnings ? '#F59E0B' : '#1D9E75'), color: 'white', border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: swapSaving ? 'default' : 'pointer' }}>
                    {swapSaving ? '⏳ Tausche…' : canSwapDirectly ? '↔ Jetzt tauschen' : '↔ Vorschlag senden'}
                  </button>
                  <button onClick={() => setSwapTarget(null)} style={{ padding: '11px 14px', background: 'white', border: '1px solid #ddd', borderRadius: 10, fontSize: 13, color: '#555', cursor: 'pointer' }}>Abbrechen</button>
                </div>
              </div>
            </div>
          )
        })()}
        {nwSwapTarget && nwSwapSource && (() => {
          const { tag: t1, slot: s1, entry: e1 } = nwSwapSource
          const { tag: t2, slot: s2, entry: e2 } = nwSwapTarget
          const mbs = members.length ? members : DEFAULT_MEMBERS
          const nwAttendance = nextWeekData?.attendance ?? []
          const nwMealsData = nextWeekData?.mealsData ?? {}
          const pc1 = getPersonCountForSlot(t1, s1, nwAttendance, mbs)
          const pc2 = getPersonCountForSlot(t2, s2, nwAttendance, mbs)
          const anw1 = getNwSlotAnwesend(t1, s1)
          const anw2 = getNwSlotAnwesend(t2, s2)
          const chef1MissingAtSlot2 = !anw2.includes(e1.chef)
          const chef2MissingAtSlot1 = !anw1.includes(e2.chef)
          const rezept1 = nwMealsData[e1.gericht]
          const rezept2 = nwMealsData[e2.gericht]
          const allergie1 = rezept1 ? checkAllergiesForSwap(rezept1, t1, s1, t2, s2, mbs, nwAttendance) : []
          const allergie2 = rezept2 ? checkAllergiesForSwap(rezept2, t2, s2, t1, s1, mbs, nwAttendance) : []
          const fresh1 = rezept1 ? checkFreshnessWarning(rezept1, t1, t2) : false
          const fresh2 = rezept2 ? checkFreshnessWarning(rezept2, t2, t1) : false
          const canSwapDirectly = canEditWeek(currentUser, 'nw')
          const hasWarnings = chef1MissingAtSlot2 || chef2MissingAtSlot1 || allergie1.length > 0 || allergie2.length > 0 || fresh1 || fresh2 || pc1 !== pc2
          return (
            <div style={{ position: 'fixed', inset: 0, zIndex: 200, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
              <div style={{ flex: 1, background: 'rgba(0,0,0,0.35)' }} onClick={() => setNwSwapTarget(null)} />
              <div style={{ background: 'white', borderRadius: '16px 16px 0 0', padding: '18px 16px 28px', maxHeight: '80vh', overflowY: 'auto' }}>
                <div style={{ fontSize: 14, fontWeight: 700, textAlign: 'center', marginBottom: 14 }}>↔ Nächste Woche tauschen</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14, background: '#f9f9f9', padding: '10px 12px', borderRadius: 10 }}>
                  <div style={{ flex: 1, textAlign: 'center' }}>
                    <div style={{ fontSize: 20 }}>{e1.emoji}</div>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#111' }}>{e1.gericht}</div>
                    <div style={{ fontSize: 10, color: '#888' }}>{t1} {s1 === 'Mittag' ? '☀️' : '🌙'} ({pc1} P.)</div>
                  </div>
                  <div style={{ fontSize: 18, color: '#1D9E75', fontWeight: 700 }}>↔</div>
                  <div style={{ flex: 1, textAlign: 'center' }}>
                    <div style={{ fontSize: 20 }}>{e2.emoji}</div>
                    <div style={{ fontSize: 12, fontWeight: 700, color: '#111' }}>{e2.gericht}</div>
                    <div style={{ fontSize: 10, color: '#888' }}>{t2} {s2 === 'Mittag' ? '☀️' : '🌙'} ({pc2} P.)</div>
                  </div>
                </div>
                {pc1 !== pc2 && (
                  <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 8, padding: '8px 10px', marginBottom: 8, fontSize: 11, color: '#1E40AF' }}>
                    👥 Personenzahlen unterscheiden sich ({pc1} ↔ {pc2}) – Mengen werden automatisch umgerechnet
                  </div>
                )}
                {(allergie1.length > 0 || allergie2.length > 0) && (
                  <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#92400E', marginBottom: 4 }}>⚠️ Allergie-Hinweis</div>
                    {allergie1.map((w, i) => (
                      <div key={`a1-${i}`} style={{ fontSize: 11, color: '#92400E', marginBottom: 2 }}>
                        {w} bei {e1.gericht} → {t2}
                      </div>
                    ))}
                    {allergie2.map((w, i) => (
                      <div key={`a2-${i}`} style={{ fontSize: 11, color: '#92400E', marginBottom: 2 }}>
                        {w} bei {e2.gericht} → {t1}
                      </div>
                    ))}
                  </div>
                )}
                {(fresh1 || fresh2) && (
                  <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#92400E', marginBottom: 4 }}>❄️ Frische-Hinweis</div>
                    {fresh1 && <div style={{ fontSize: 11, color: '#92400E' }}>{e1.gericht} enthält empfindliche Zutaten – auf {t2} verschoben</div>}
                    {fresh2 && <div style={{ fontSize: 11, color: '#92400E' }}>{e2.gericht} enthält empfindliche Zutaten – auf {t1} verschoben</div>}
                  </div>
                )}
                {(chef1MissingAtSlot2 || chef2MissingAtSlot1) && (
                  <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: '#991B1B', marginBottom: 6 }}>👨‍🍳 Koch nicht anwesend</div>
                    {chef1MissingAtSlot2 && (
                      <div style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 4 }}>{personNames[e1.chef]} ist {t2} {s2 === 'Mittag' ? 'mittags' : 'abends'} nicht da – wer kocht {e1.gericht}?</div>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {mbs.filter(m => anw2.includes(m.id as Chef)).map(m => {
                            const cc = CFG[m.id] ?? Object.values(CFG)[0]
                            const active = (nwSwapChef2 ?? e1.chef) === m.id
                            return <button key={m.id} onClick={() => setNwSwapChef2(m.id as Chef)} style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${active ? cc.c : '#ddd'}`, background: active ? cc.bg : 'white', color: active ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>{personNames[m.id] ?? m.id}</button>
                          })}
                        </div>
                      </div>
                    )}
                    {chef2MissingAtSlot1 && (
                      <div>
                        <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 4 }}>{personNames[e2.chef]} ist {t1} {s1 === 'Mittag' ? 'mittags' : 'abends'} nicht da – wer kocht {e2.gericht}?</div>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {mbs.filter(m => anw1.includes(m.id as Chef)).map(m => {
                            const cc = CFG[m.id] ?? Object.values(CFG)[0]
                            const active = (nwSwapChef1 ?? e2.chef) === m.id
                            return <button key={m.id} onClick={() => setNwSwapChef1(m.id as Chef)} style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${active ? cc.c : '#ddd'}`, background: active ? cc.bg : 'white', color: active ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>{personNames[m.id] ?? m.id}</button>
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {!canSwapDirectly && (
                  <div style={{ fontSize: 11, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                    ⏳ Dein Tausch-Vorschlag geht als Antrag an {personNames[getWochenchef('nw')] || personNames[getOrgOrAdmin()] || 'den NW-Chef'}.
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <button onClick={() => void handleNwSwapConfirm()} disabled={nwSwapSaving} style={{ flex: 1, padding: '11px 0', background: nwSwapSaving ? '#aaa' : (hasWarnings ? '#F59E0B' : '#1D9E75'), color: 'white', border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: nwSwapSaving ? 'default' : 'pointer' }}>
                    {nwSwapSaving ? '⏳ Tausche…' : canSwapDirectly ? '↔ Jetzt tauschen' : '↔ Vorschlag senden'}
                  </button>
                  <button onClick={() => setNwSwapTarget(null)} style={{ padding: '11px 14px', background: 'white', border: '1px solid #ddd', borderRadius: 10, fontSize: 13, color: '#555', cursor: 'pointer' }}>Abbrechen</button>
                </div>
              </div>
            </div>
          )
        })()}
        <div className="topbar">
          <button className="back" onClick={() => setView('home')}>‹</button>
          <h1>📋 Wochenplan</h1>
        </div>
        <div className="content">
          {swapSource && !swapTarget && (
            <div style={{ background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 10, padding: '10px 14px', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 18 }}>{swapSource.entry.emoji}</span>
              <div style={{ flex: 1, fontSize: 12, color: '#085041' }}>
                <span style={{ fontWeight: 700 }}>Tausch-Modus:</span> Antippe eine andere Mahlzeit als Zielplatz
              </div>
              <button onClick={handleSwapCancel} style={{ fontSize: 11, color: '#555', background: 'white', border: '1px solid #ddd', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' }}>✕ Abbrechen</button>
            </div>
          )}
          {nwSwapSource && !nwSwapTarget && (
            <div style={{ background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 10, padding: '10px 14px', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 18 }}>{nwSwapSource.entry.emoji}</span>
              <div style={{ flex: 1, fontSize: 12, color: '#085041' }}>
                <span style={{ fontWeight: 700 }}>NW-Tausch-Modus:</span> Antippe ein Gericht der nächsten Woche als Zielplatz
              </div>
              <button onClick={handleNwSwapCancel} style={{ fontSize: 11, color: '#555', background: 'white', border: '1px solid #ddd', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' }}>✕ Abbrechen</button>
            </div>
          )}
          {(() => {
            const ws = weekStart || getMondayIso()
            return (
              <div style={{ textAlign: 'center', fontSize: 12, color: '#888', marginBottom: 8 }}>
                KW {getKW(ws)} · {getWeekRange(ws)}
              </div>
            )
          })()}
          {renderPlanSettingsButtons('week')}
          {renderWochenchefDecisions()}
          {plannedDays.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px 0' }}>
              <div style={{ fontSize: 36, marginBottom: 10 }}>🐀</div>
              <div style={{ fontSize: 13, color: '#aaa' }}>Noch kein Plan – Rémy wartet!</div>
            </div>
          ) : (
            <>
              {pastPlannedDays.length > 0 && (
                <button
                  onClick={() => setShowPastDays(v => !v)}
                  style={{ background: 'none', border: 'none', color: '#aaa', fontSize: 11, cursor: 'pointer', padding: '0 0 10px', display: 'block' }}
                >
                  {showPastDays ? '↑ Vergangene Tage ausblenden' : `↓ Vergangene Tage anzeigen (${pastPlannedDays.length})`}
                </button>
              )}
              {(showPastDays ? [...pastPlannedDays, ...futureActiveDays] : futureActiveDays).map(tag => {
              const mittag = getSlot(weekPlan, tag, 'Mittag')
              const abend = getSlot(weekPlan, tag, 'Abend')
              const isLoading = dayLoading === tag
              const isPending = pendingDay?.tag === tag
              return (
                <div key={tag} style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 14, overflow: 'hidden' }}>
                  <div style={{ padding: '8px 12px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center' }}>
                    <span style={{ flex: 1, fontSize: 12, fontWeight: 700, color: tag === today ? '#085041' : '#666', textTransform: 'uppercase', letterSpacing: '.5px' }}>
                      {tag}<span style={{ textTransform: 'none', fontWeight: 400, letterSpacing: 0, color: tag === today ? '#4a9a82' : '#aaa' }}>, {getTagDate(weekMonday, tag)}</span>
                    </span>
                    {tag === today && <span className="pill today">Heute</span>}
                    {!isLoading && !isPending && (
                      <button
                        onClick={() => replanDay(tag)}
                        title="Rémy neu vorschlagen"
                        style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 14, color: '#ccc', padding: '0 0 0 8px', lineHeight: 1 }}
                      >↺</button>
                    )}
                  </div>

                  {isLoading && (
                    <div style={{ padding: '10px 12px', fontSize: 12, color: '#aaa' }}>🐀 Rémy schlägt vor…</div>
                  )}

                  {isPending && pendingDay && (
                    <>
                      <div style={{ padding: '4px 12px 2px', fontSize: 10, color: '#1D9E75', fontWeight: 600 }}>Neuer Vorschlag · Koch antippen zum Ändern</div>
                      {pendingDay.entries.map(e => {
                        const key = `pd-${tag}-${e.slot}`
                        const c = CFG[e.chef] ?? Object.values(CFG)[0]
                        return (
                          <div key={e.slot}>
                            <div style={{ padding: '7px 12px', borderTop: '1px solid #f5f5f5', display: 'flex', alignItems: 'center', gap: 8 }}>
                              <SlotPill slot={e.slot} />
                              <span style={{ flex: 1, fontSize: 12, fontWeight: 500, color: '#111' }}>{e.emoji} {e.gericht}</span>
                              <button onClick={() => setChefPickerKey(chefPickerKey === key ? null : key)} className="chef-b" style={{ background: c.bg, color: c.c, border: 'none', cursor: 'pointer' }}>{e.chef}</button>
                            </div>
                            {chefPickerKey === key && (
                              <ChefPicker current={e.chef} onSelect={chef => changePendingDayChef(e.slot, chef)} personNames={personNames} members={members} />
                            )}
                          </div>
                        )
                      })}
                      <div style={{ display: 'flex', gap: 6, padding: '8px 12px' }}>
                        <button onClick={confirmPendingDay} disabled={saving} style={{ flex: 1, padding: '7px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 11, fontWeight: 600, cursor: 'pointer', opacity: saving ? 0.6 : 1 }}>
                          {saving ? '⏳…' : `✅ Bestätigen (${personNames[wochenchef] || wochenchef})`}
                        </button>
                        <button onClick={() => setPendingDay(null)} style={{ padding: '7px 12px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 12, cursor: 'pointer', color: '#666' }}>✕</button>
                      </div>
                    </>
                  )}

                  {!isLoading && !isPending && ([mittag, abend] as const).map((e, i) => {
                    const slot = (i === 0 ? 'Mittag' : 'Abend') as WochenSlot
                    if (!e) {
                      if (slot === 'Mittag' && !hasMittag(tag)) return null
                      if (WOCHENTAGE.indexOf(tag) < todayWocheIdx) return null
                      return renderNewSlotPicker(tag, slot)
                    }
                    const key = `${tag}-${slot}`
                    const isEditing = editMealKey === key
                    const isAttendanceEdit = attendanceEditKey === key
                    const canEdit = !planConfirmed || currentUser === wochenchef
                    const canProposeChef = !shopDone
                    const slotAnwesend = getSlotAnwesend(tag, slot)
                    const wvIsSwapSource = swapSource?.tag === tag && swapSource?.slot === slot
                    const wvIsSwapMode = !!swapSource
                    return (
                      <div key={slot} style={{ borderTop: '1px solid #f0f0f0', background: wvIsSwapSource ? '#E1F5EE' : wvIsSwapMode ? '#f9fff9' : 'transparent' }}>
                        <div style={{ padding: '8px 12px 3px', display: 'flex', alignItems: 'center', gap: 6 }}>
                          <SlotPill slot={slot} />
                          <span
                            onClick={canProposeChef && !wvIsSwapMode ? () => toggleEditMeal(key) : undefined}
                            style={{ fontSize: 11, color: '#555', cursor: canProposeChef && !wvIsSwapMode ? 'pointer' : 'default', textDecoration: canProposeChef && !wvIsSwapMode ? 'underline' : 'none', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
                          >Koch: {personNames[e.chef]}</span>
                          <span style={{ fontSize: 10, color: '#ddd' }}>·</span>
                          <span
                            onClick={() => !wvIsSwapMode && setAttendanceEditKey(isAttendanceEdit ? null : key)}
                            style={{ fontSize: 11, color: '#555', cursor: wvIsSwapMode ? 'default' : 'pointer', textDecoration: wvIsSwapMode ? 'none' : 'underline', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
                          >Essen: {slotEssenLabel(tag, slot)}</span>
                          {!wvIsSwapMode && hasPendingChefProposal(tag, slot) && (
                            <span style={{ marginLeft: 'auto', fontSize: 10, color: '#92400E', background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 5, padding: '1px 6px' }}>⏳ Koch-Vorschlag</span>
                          )}
                          {!wvIsSwapMode && !shopDone && hasPendingSwapProposal(tag, slot) && (
                            <span style={{ marginLeft: 'auto', fontSize: 10, color: '#92400E', background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 5, padding: '1px 6px' }}>⏳ Tausch-Vorschlag</span>
                          )}
                          {planConfirmed && !shopDone && !wvIsSwapMode && WOCHENTAGE.indexOf(tag) >= WOCHENTAGE.indexOf(today) && (
                            <button
                              onClick={() => handleSwapStart(tag, slot, e)}
                              style={{ marginLeft: 'auto', fontSize: 10, color: '#555', background: 'none', border: '1px solid #ddd', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', lineHeight: 1.4 }}
                            >↔</button>
                          )}
                          {wvIsSwapSource && (
                            <button onClick={handleSwapCancel} style={{ marginLeft: 'auto', fontSize: 10, color: '#B91C1C', fontWeight: 700, background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px' }}>✕ Abbrechen</button>
                          )}
                          {wvIsSwapMode && !wvIsSwapSource && WOCHENTAGE.indexOf(tag) >= WOCHENTAGE.indexOf(today) && (
                            <button
                              onClick={() => handleSwapSelectTarget(tag, slot, e)}
                              style={{ marginLeft: 'auto', fontSize: 10, color: '#1D9E75', background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', fontWeight: 700 }}
                            >↔ Hier tauschen</button>
                          )}
                        </div>
                        {isEditing && canProposeChef && !wvIsSwapMode && (
                          <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
                            {planConfirmed && currentUser !== wochenchef && !canEditSettings && (
                              <div style={{ fontSize: 10, color: '#92400E', padding: '2px 0 6px' }}>⏳ Vorschlag an {personNames[wochenchef]}</div>
                            )}
                            <ChefPicker current={e.chef} onSelect={chef => changeActiveChef(tag, slot, chef)} personNames={personNames} members={members} />
                          </div>
                        )}
                        {planConfirmed && canEditWeek(currentUser, 'cw') && !shopDone && !wvIsSwapMode && (() => {
                          const isGerichtOpen = gerichtEditKey === key
                          const stockItems = [...freezerItems, ...pantryItems]
                          return (
                            <div style={{ borderTop: '1px solid #f5f5f5' }}>
                              <button
                                onClick={() => { if (isGerichtOpen) { setGerichtEditKey(null); setMealSubMode(null); setManualDishTyp(null) } else { setGerichtEditKey(key); setEditMealKey(null); setMealSubMode(null); setManualDishTyp(null) } }}
                                style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isGerichtOpen ? '#1D9E75' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                              >✏️ Gericht ändern</button>
                              {isGerichtOpen && (
                                <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
                                  {gerichtAendernPanel({
                                    subMode: mealSubMode,
                                    setSubMode: setMealSubMode,
                                    textInput: manualDishInput,
                                    setTextInput: setManualDishInput,
                                    manualTyp: manualDishTyp,
                                    setManualTyp: setManualDishTyp,
                                    stockItems,
                                    remyBusy: slotLoading === key,
                                    anyBusy: (slotLoading !== null && slotLoading !== key) || dayLoading !== null,
                                    currentTyp: e.mahlzeitTyp as 'leicht' | 'normal' | undefined,
                                    onRemy: () => replanSlot(tag, slot),
                                    onTypToggle: () => replanSlot(tag, slot, e.mahlzeitTyp === 'leicht' ? 'normal' : 'leicht'),
                                    onApplyManual: (name, typ?) => applyActiveManualDish(tag, slot, name, typ),
                                    bookConfirm: pendingBookConfirm,
                                    rezeptbuchEntries,
                                    eigenMembers: slotAnwesend.map(id => { const m = activeMembers.find(m => m.id === id); return { id, name: personNames[id] ?? id, allergien: m?.allergien ?? [] } }),
                                    eigenNorm: normalizeEigenesEssen(e.eigenesEssen),
                                    eigenSelectedPerson: mealEigenPerson,
                                    setEigenSelectedPerson: setMealEigenPerson,
                                    onApplyEigen: (personId, text) => { void applyActiveEigen(tag, slot, personId, text) },
                                    onClearEigen: (personId) => { void clearActiveEigen(tag, slot, personId) },
                                    onApplyStock: (name, emoji) => applyActiveStockItem(tag, slot, name, emoji),
                                    onApplyErgaenzung: (text) => {
                                      void handleWishSubmit({ id: crypto.randomUUID(), person: currentUser!, tag, slot, type: 'ergaenzung', text, postConfirm: false })
                                      setMealSubMode(null); setManualDishInput('')
                                      setMealErgSaved(true); setTimeout(() => setMealErgSaved(false), 2500)
                                    },
                                    flash: mealErgSaved,
                                    onOpenRezeptbuch: () => setRezeptbuchSelect({
                                      tag, slot: slot as 'Mittag' | 'Abend',
                                      applyFn: (sel) => {
                                        const bookRezept = { ...sel.rezept, quelle: 'rezeptbuch' as string }
                                        const newPlan = weekPlan.map(p => p.tag === tag && p.slot === slot ? { ...p, gericht: sel.gericht, emoji: sel.emoji, minuten: sel.minuten, quelle: 'rezeptbuch' } : p)
                                        void onWeekPlanChange(newPlan, { ...mealsData, [sel.gericht]: bookRezept, [mealsKey(tag, slot as 'Mittag' | 'Abend')]: { ...bookRezept, fuerGericht: sel.gericht } })
                                        closeMealPanel()
                                      },
                                    }),
                                    onMoveClick: !wvIsSwapMode && !moveSource ? () => { setMoveSource({ tag, slot, entry: e }); setRemoveConfirmKey(null); setGerichtEditKey(null) } : undefined,
                                    onRemoveClick: !wvIsSwapMode && !moveSource ? () => setRemoveConfirmKey(removeConfirmKey === key ? null : key) : undefined,
                                    removeConfirmNode: removeConfirmKey === key && !wvIsSwapMode && !moveSource ? (
                                      <div style={{ padding: '8px 4px 0', background: '#FEF2F2', borderRadius: 6, marginTop: 4 }}>
                                        <div style={{ fontSize: 12, color: '#B91C1C', fontWeight: 600, marginBottom: 6 }}>
                                          {e.emoji} {e.gericht} wirklich entfernen?
                                        </div>
                                        {shopDone && (
                                          <div style={{ fontSize: 11, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 6, padding: '4px 8px', marginBottom: 6 }}>
                                            Einkauf ist abgeschlossen – trotzdem entfernen?
                                          </div>
                                        )}
                                        <div style={{ display: 'flex', gap: 6 }}>
                                          <button onClick={() => void handleRemoveRequest(tag, slot, e)} style={{ flex: 2, padding: '7px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>
                                            {currentUser === wochenchef || canEditSettings ? '🗑 Ja, entfernen' : '📤 Entfernen vorschlagen'}
                                          </button>
                                          <button onClick={() => setRemoveConfirmKey(null)} style={{ flex: 1, padding: '7px', background: 'white', border: '1px solid #ddd', borderRadius: 7, fontSize: 11, cursor: 'pointer', color: '#555' }}>Abbrechen</button>
                                        </div>
                                      </div>
                                    ) : undefined,
                                  })}
                                  <button onClick={() => replanDay(tag)} disabled={dayLoading === tag || slotLoading !== null}
                                    style={{ padding: '6px 12px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: 'pointer', fontSize: 11, color: '#888', textAlign: 'left', width: '100%', marginTop: 4 }}>
                                    ↺ ganzer Tag neu planen
                                  </button>
                                </div>
                              )}
                            </div>
                          )
                        })()}
                        {shopWarningKey === key && (() => {
                          const closed = isShoppingClosed(new Date().toISOString().slice(0, 10))
                          return closed ? (
                            <div style={{ padding: '6px 12px 8px', background: '#FFF7ED', borderTop: '1px solid #FDBA74' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
                                <div style={{ fontSize: 12, fontWeight: 600, color: '#C2410C' }}>🛒 Zutaten noch nicht eingekauft – heute {closed === 'sunday' ? 'ist Sonntag' : 'ist Feiertag'}, die Läden haben zu. Lieber etwas aus dem Vorrat?</div>
                                <button onClick={() => setShopWarningKey(null)} style={{ background: 'none', border: 'none', color: '#999', fontSize: 16, cursor: 'pointer', padding: 0, lineHeight: 1, flexShrink: 0, marginLeft: 6 }}>✕</button>
                              </div>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button onClick={() => { setShopWarningKey(null); setGerichtEditKey(key); setMealSubMode('pantry') }}
                                  style={{ flex: 1, padding: '6px 8px', border: '1px solid #FDBA74', borderRadius: 8, background: 'white', color: '#C2410C', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>❄️ Aus Vorrat</button>
                                <button onClick={() => { setShopWarningKey(null); void replanSlot(tag, slot, undefined, 'Heute ist kein Einkauf möglich – bitte wähle ein Gericht, das hauptsächlich aus Gefriertruhe und Speisekammer zubereitet werden kann.') }}
                                  style={{ flex: 1, padding: '6px 8px', border: '1px solid #FDBA74', borderRadius: 8, background: '#FFF7ED', color: '#C2410C', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>⚡ Schnell & einfach</button>
                              </div>
                            </div>
                          ) : (
                            <div style={{ padding: '4px 12px 6px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#F9FAFB', borderTop: '1px solid #F0F0F0' }}>
                              <span style={{ fontSize: 11, color: '#888' }}>🛒 Zutaten noch einkaufen</span>
                              <button onClick={() => setShopWarningKey(null)} style={{ background: 'none', border: 'none', color: '#ccc', fontSize: 14, cursor: 'pointer', padding: 0, lineHeight: 1 }}>✕</button>
                            </div>
                          )
                        })()}
                        {planConfirmed && !wvIsSwapMode && !moveSource && (currentUser !== wochenchef && !canEditSettings || shopDone) && (
                          <div style={{ borderTop: '1px solid #f5f5f5', display: 'flex', gap: 4, padding: '4px 12px 6px' }}>
                            <button
                              onClick={() => { setMoveSource({ tag, slot, entry: e }); setRemoveConfirmKey(null) }}
                              style={{ flex: 1, padding: '5px 4px', border: '1px solid #ddd', borderRadius: 7, background: 'white', cursor: 'pointer', fontSize: 11, color: '#555' }}
                            >→ Verschieben</button>
                            <button
                              onClick={() => setRemoveConfirmKey(removeConfirmKey === key ? null : key)}
                              style={{ flex: 1, padding: '5px 4px', border: `1px solid ${removeConfirmKey === key ? '#DC2626' : '#ddd'}`, borderRadius: 7, background: removeConfirmKey === key ? '#FEF2F2' : 'white', cursor: 'pointer', fontSize: 11, color: removeConfirmKey === key ? '#DC2626' : '#555' }}
                            >🗑 Entfernen</button>
                          </div>
                        )}
                        {removeConfirmKey === key && planConfirmed && !wvIsSwapMode && !moveSource && (currentUser !== wochenchef && !canEditSettings || shopDone) && (
                          <div style={{ padding: '8px 12px', background: '#FEF2F2', borderTop: '1px solid #FECACA' }}>
                            <div style={{ fontSize: 12, color: '#B91C1C', fontWeight: 600, marginBottom: 6 }}>
                              {e.emoji} {e.gericht} wirklich entfernen?
                            </div>
                            {shopDone && (
                              <div style={{ fontSize: 11, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 6, padding: '4px 8px', marginBottom: 6 }}>
                                Einkauf ist abgeschlossen – trotzdem entfernen?
                              </div>
                            )}
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button onClick={() => void handleRemoveRequest(tag, slot, e)} style={{ flex: 2, padding: '7px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>
                                {currentUser === wochenchef || canEditSettings ? '🗑 Ja, entfernen' : '📤 Entfernen vorschlagen'}
                              </button>
                              <button onClick={() => setRemoveConfirmKey(null)} style={{ flex: 1, padding: '7px', background: 'white', border: '1px solid #ddd', borderRadius: 7, fontSize: 11, cursor: 'pointer', color: '#555' }}>Abbrechen</button>
                            </div>
                          </div>
                        )}
                        {moveSource?.tag === tag && moveSource.slot === slot && (
                          <div style={{ borderTop: '1px solid #B2DFCC', background: '#F0FAF5', padding: '8px 12px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                              <span style={{ fontSize: 11, fontWeight: 600, color: '#0F6E56' }}>→ Zielslot wählen</span>
                              <button onClick={() => { setMoveSource(null); setMovePendingTarget(null) }} style={{ fontSize: 11, color: '#B91C1C', background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px' }}>✕ Abbrechen</button>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginBottom: 4 }}>
                              {WOCHENTAGE.flatMap(t =>
                                (['Mittag', 'Abend'] as const).map(s => {
                                  if (s === 'Mittag' && !hasMittag(t)) return null
                                  if (t === tag && s === slot) return null
                                  const isPast = WOCHENTAGE.indexOf(t) < todayWocheIdx
                                  const existing = getSlot(weekPlan, t, s)
                                  const isPendingThis = movePendingTarget?.tag === t && movePendingTarget.slot === s && !movePendingTarget.isNextWeek
                                  return (
                                    <button
                                      key={`${t}-${s}`}
                                      disabled={isPast}
                                      onClick={() => isPendingThis ? void handleMoveRequest(t, s, false) : setMovePendingTarget({ tag: t, slot: s, isNextWeek: false })}
                                      style={{ padding: '5px 6px', border: `1px solid ${isPendingThis ? '#1D9E75' : '#ddd'}`, borderRadius: 7, background: isPendingThis ? '#E1F5EE' : 'white', cursor: isPast ? 'default' : 'pointer', textAlign: 'left', opacity: isPast ? 0.4 : 1, fontSize: 10 }}
                                    >
                                      <span style={{ color: '#888' }}>{TAG_SHORT[t]} {s === 'Mittag' ? '☀️' : '🌙'}</span>
                                      <br />
                                      <span style={{ fontWeight: existing ? 600 : 400, color: existing ? '#333' : '#bbb' }}>
                                        {existing ? `${existing.emoji} ${existing.gericht.slice(0, 14)}${existing.gericht.length > 14 ? '…' : ''}` : '— leer'}
                                      </span>
                                    </button>
                                  )
                                })
                              )}
                            </div>
                            {onNextWeekDataChange && (
                              <div>
                                <div style={{ fontSize: 10, color: '#888', fontWeight: 600, margin: '4px 0 4px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Nächste Woche</div>
                                {!nextWeekData?.plan?.length ? (
                                  <div style={{ fontSize: 11, color: '#bbb', fontStyle: 'italic' }}>Nächste Woche ist noch nicht geplant</div>
                                ) : (
                                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                                    {WOCHENTAGE.flatMap(t =>
                                      (['Mittag', 'Abend'] as const).map(s => {
                                        if (s === 'Mittag' && !hasMittag(t)) return null
                                        const existing = nextWeekData.plan!.find(en => en.tag === t && en.slot === s)
                                        const isPendingThis = movePendingTarget?.tag === t && movePendingTarget.slot === s && movePendingTarget.isNextWeek
                                        return (
                                          <button
                                            key={`nw-${t}-${s}`}
                                            onClick={() => isPendingThis ? void handleMoveRequest(t, s, true) : setMovePendingTarget({ tag: t, slot: s, isNextWeek: true })}
                                            style={{ padding: '5px 6px', border: `1px solid ${isPendingThis ? '#1D9E75' : '#ddd'}`, borderRadius: 7, background: isPendingThis ? '#E1F5EE' : 'white', cursor: 'pointer', textAlign: 'left', fontSize: 10 }}
                                          >
                                            <span style={{ color: '#888' }}>NW {TAG_SHORT[t]} {s === 'Mittag' ? '☀️' : '🌙'}</span>
                                            <br />
                                            <span style={{ fontWeight: existing ? 600 : 400, color: existing ? '#333' : '#bbb' }}>
                                              {existing ? `${existing.emoji} ${existing.gericht.slice(0, 14)}${existing.gericht.length > 14 ? '…' : ''}` : '— leer'}
                                            </span>
                                          </button>
                                        )
                                      })
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                            {movePendingTarget && (
                              <div style={{ marginTop: 8, padding: '8px', background: 'white', border: '1px solid #1D9E75', borderRadius: 8 }}>
                                <div style={{ fontSize: 11, color: '#0F6E56', fontWeight: 600, marginBottom: 4 }}>
                                  → Nach {movePendingTarget.isNextWeek ? 'nächste Woche, ' : ''}{movePendingTarget.tag} {movePendingTarget.slot === 'Mittag' ? 'Mittag' : 'Abend'} verschieben?
                                </div>
                                {(() => {
                                  const tgt = movePendingTarget.isNextWeek
                                    ? nextWeekData?.plan?.find(en => en.tag === movePendingTarget.tag && en.slot === movePendingTarget.slot)
                                    : weekPlan.find(en => en.tag === movePendingTarget.tag && en.slot === movePendingTarget.slot)
                                  const willSwap = !!tgt && !movePendingTarget.isNextWeek
                                  return tgt ? (
                                    <div style={{ fontSize: 11, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 6, padding: '4px 8px', marginBottom: 6 }}>
                                      {willSwap ? `↔ ${tgt.emoji} ${tgt.gericht} wird getauscht` : `⚠️ ${tgt.emoji} ${tgt.gericht} wird ersetzt`}
                                    </div>
                                  ) : null
                                })()}
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <button
                                    onClick={() => void handleMoveRequest(movePendingTarget.tag, movePendingTarget.slot, movePendingTarget.isNextWeek)}
                                    disabled={moveSaving}
                                    style={{ flex: 2, padding: '7px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: moveSaving ? 'default' : 'pointer', opacity: moveSaving ? 0.6 : 1 }}
                                  >
                                    {moveSaving ? '⏳…' : currentUser === wochenchef || canEditSettings ? ((() => { const tgt = weekPlan.find(en => en.tag === movePendingTarget.tag && en.slot === movePendingTarget.slot); return !movePendingTarget.isNextWeek && tgt ? '↔ Tauschen' : '✓ Verschieben' })()) : '📤 Vorschlagen'}
                                  </button>
                                  <button onClick={() => setMovePendingTarget(null)} style={{ flex: 1, padding: '7px', background: 'white', border: '1px solid #ddd', borderRadius: 7, fontSize: 11, cursor: 'pointer', color: '#555' }}>Zurück</button>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                        {isAttendanceEdit && !wvIsSwapMode && (
                          <div style={{ padding: '6px 12px 8px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, background: '#f9f9f9', borderTop: '1px solid #f0f0f0' }}>
                            <span style={{ fontSize: 11, color: '#888', width: '100%' }}>Wer isst mit?</span>
                            {allChefIds.map(c => {
                              const on = slotAnwesend.includes(c)
                              const cc = CFG[c] ?? Object.values(CFG)[0]
                              return canEdit ? (
                                <button key={c} onClick={() => toggleSlotAttendance(tag, slot, c)}
                                  style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${on ? cc.c : '#ddd'}`, background: on ? cc.bg : 'white', color: on ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
                                >{personNames[c] ?? c}</button>
                              ) : (
                                <span key={c} style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${on ? cc.c : '#e5e7eb'}`, background: on ? cc.bg : '#f3f4f6', color: on ? cc.c : '#ccc', fontSize: 11, fontWeight: 700 }}>{personNames[c] ?? c}</span>
                              )
                            })}
                            {(() => {
                              const dayAtt = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
                              const g = (dayAtt?.gaeste as number | undefined) ?? 0
                              return (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                  <span style={{ fontSize: 11, color: '#888' }}>Gäste:</span>
                                  <button onClick={() => changeGaeste(tag, -1)} disabled={g === 0} style={{ width: 22, height: 22, borderRadius: 6, border: '1px solid #ddd', background: 'white', fontSize: 14, cursor: g > 0 ? 'pointer' : 'default', opacity: g > 0 ? 1 : 0.4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>−</button>
                                  <span style={{ fontSize: 12, minWidth: 16, textAlign: 'center', fontWeight: 600 }}>{g}</span>
                                  <button onClick={() => changeGaeste(tag, 1)} style={{ width: 22, height: 22, borderRadius: 6, border: '1px solid #ddd', background: 'white', fontSize: 14, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>+</button>
                                </div>
                              )
                            })()}
                            <button onClick={() => setAttendanceEditKey(null)} style={{ marginLeft: 'auto', padding: '4px 10px', border: '1px solid #ddd', borderRadius: 8, background: 'white', color: '#888', fontSize: 11, cursor: 'pointer' }}>Fertig</button>
                          </div>
                        )}
                        <div
                          onClick={() => openRecipe(e.gericht, e.emoji, e.tag, e.slot)}
                          style={{ padding: '3px 12px 10px', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                        >
                          <span style={{ fontSize: 18 }}>{e.emoji}</span>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: '#111', display: 'flex', alignItems: 'center', gap: 4 }}>
                              {e.gericht}<span style={{ fontSize: 10, color: '#bbb' }}>›</span>
                              {e.mahlzeitTyp === 'leicht' && <span style={{ fontSize: 9, background: '#EEF2FF', color: '#4338CA', borderRadius: 4, padding: '1px 5px', fontWeight: 600 }}>leicht</span>}
                              {getRecipeAllergenWarningsForEntry(getMeal(mealsData, e.tag, e.slot, e.gericht), e).length > 0 && (
                                <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, borderRadius: '50%', background: '#EF4444', color: 'white', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>!</span>
                              )}
                              {shoppingList.some(i => i.erledigt && i.tag === tag && i.slot === slot && i.gericht === e.gericht) && (
                                <span style={{ fontSize: 9, background: '#DCFCE7', color: '#15803D', borderRadius: 4, padding: '1px 5px', fontWeight: 600, flexShrink: 0 }}>🛒✓</span>
                              )}
                              {(() => { const w = getErnährungsWarnung(e, weekPlan); return w ? <span style={{ fontSize: 9, background: '#FEF3C7', color: '#D97706', borderRadius: 4, padding: '1px 5px', fontWeight: 600, flexShrink: 0 }}>{w}</span> : null })()}
                            </div>
                            {(() => {
                              const rezept = getMeal(mealsData, e.tag, e.slot, e.gericht)
                              const ersetzt = getErsetzteFromZutaten(rezept?.zutaten, normalizeEigenesEssen(e.eigenesEssen))
                              const warnings = getRecipeAllergenWarningsForEntry(rezept, e)
                              const eKey = `confirmed-${e.tag}-${e.slot}`
                              const isExp = expandedAllergenKeys.has(eKey)
                              return (
                                <>
                                  {warnings.length > 0 && (
                                    <div style={{ fontSize: 10, color: '#991B1B', marginTop: 1 }}>⚠️ ungelöst: {warnings.join(' · ')}</div>
                                  )}
                                  {ersetzt.length > 0 && (
                                    <div style={{ marginTop: 1 }}>
                                      <span role="button" onClick={ev => { ev.stopPropagation(); setExpandedAllergenKeys(prev => { const n = new Set(prev); if (n.has(eKey)) n.delete(eKey); else n.add(eKey); return n }) }} style={{ fontSize: 10, color: '#D97706', cursor: 'pointer' }}>
                                        🔸 angepasst für {extractPersonNames(ersetzt)} {isExp ? '▾' : '▸'}
                                      </span>
                                      {isExp && <div style={{ fontSize: 10, color: '#888', marginTop: 1 }}>{formatErsetzteZutatenKurz(ersetzt)}</div>}
                                    </div>
                                  )}
                                </>
                              )
                            })()}
                            {planSettings?.mahlzeitenBestaetigt && planSettings.mahlzeitenKonfig?.[tag] && (() => {
                              const k = planSettings.mahlzeitenKonfig![tag]
                              const erwartet = slot === 'Mittag' ? (k.mittag === 'kein' ? undefined : k.mittag) : k.abend
                              if (erwartet && erwartet !== e.mahlzeitTyp && e.mahlzeitTyp !== undefined) {
                                return <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>ℹ️ Mahlzeit-Typ geändert – Gericht über ✏️ anpassen.</div>
                              }
                              return null
                            })()}
                            {e.resteEsser && Object.entries(e.resteEsser).map(([p, t]) => (
                              <div key={p} style={{ fontSize: 10, color: '#92400E', marginTop: 1 }}>🍲 {personNames[p] ?? p}: {t}</div>
                            ))}
                            {Object.entries(normalizeEigenesEssen(e.eigenesEssen)).map(([p, t]) => {
                              const pm = activeMembers.find(m => m.id === p)
                              const allergien = pm?.allergien ?? []
                              const canRemove = canEditSettings || currentUser === wochenchef || p === currentUser
                              return (
                                <div key={p} style={{ fontSize: 10, color: '#555', marginTop: 1, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 4 }}>
                                  <span>
                                    🙋 {personNames[p] ?? p}{t ? `: ${t}` : ': eigenes Essen'}
                                    {allergien.length > 0 && <span style={{ color: '#D97706' }}> · beachten: {allergien.join(', ')}</span>}
                                  </span>
                                  {canRemove && (
                                    <button onClick={() => { void clearActiveEigen(e.tag, e.slot, p) }}
                                      style={{ flexShrink: 0, padding: '0px 5px', border: '1px solid #FECACA', borderRadius: 5, background: '#FEF2F2', color: '#DC2626', fontSize: 10, fontWeight: 700, cursor: 'pointer' as const, lineHeight: '16px' }}
                                    >✕</button>
                                  )}
                                </div>
                              )
                            })}
                            {(Object.keys(normalizeEigenesEssen(e.eigenesEssen)).length + Object.keys(e.resteEsser ?? {}).length) > 0 && (() => {
                              const excludedNames = [...Object.keys(normalizeEigenesEssen(e.eigenesEssen)), ...Object.keys(e.resteEsser ?? {})].map(p => personNames[p] ?? p)
                              return shopDone
                                ? <div style={{ fontSize: 10, color: '#92400E', marginTop: 1 }}>🛒 Es wird jetzt weniger gebraucht</div>
                                : <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>ℹ️ {excludedNames.join(', ')} {excludedNames.length === 1 ? 'isst' : 'essen'} heute selbst – Rezept manuell anpassen falls nötig</div>
                            })()}
                            <div style={{ fontSize: 11, color: '#aaa' }}>{e.minuten} min</div>
                          </div>
                        </div>
                        <SlotWunschPanel
                          tag={tag} slot={slot} wishes={wishes} personNames={personNames} originalEntry={e}
                          members={activeMembers}
                          isWochenchef={currentUser === wochenchef} planConfirmed={planConfirmed}
                          selectedAltId={chefAltSelection[`${tag}-${slot}`] ?? 'original'} checkedErgIds={chefErgaenzungIds}
                          onSelectAlt={(id) => setChefAltSelection(prev => ({ ...prev, [`${tag}-${slot}`]: id }))}
                          onToggleErg={(wishId) => setChefErgaenzungIds(prev => prev.includes(wishId) ? prev.filter(id => id !== wishId) : [...prev, wishId])}
                        />
                        <WishesSection
                          tag={tag} wishes={wishes} freezerItems={freezerItems} pantryItems={pantryItems}
                          personNames={personNames} members={activeMembers} mittagsloseTage={mittagsloseTage} lockedSlot={slot} showExisting={false}
                          canAdd={!shopDone && !wishDeadlinePassed && !planConfirmed}
                          deadlineHint={wishDeadlineHint} wishHint={currentUser === wochenchef || canEditSettings ? undefined : wishHint}
                          isOpen={wishFormKey === `${tag}-${slot}`} initialPerson={currentUser} familyPrompt={familyPrompt}
                          onOpen={() => openWishForm(tag, slot)} onClose={closeWishForm} onSubmitWish={handleWishSubmit} onRemove={removeWish}
                          fullWidth
                        />
                        {planConfirmed && !(currentUser === wochenchef || canEditSettings) && !shopDone && (() => {
                          const pKey = `${tag}-${slot}`
                          const myProposal = proposals.find(p => p.type === 'gericht' && p.tag === tag && p.slot === slot && p.vonChef === currentUser)
                          if (myProposal?.ablehnungsGrund) {
                            return (
                              <div style={{ borderTop: '1px solid #f5f5f5', padding: '6px 12px 8px' }}>
                                <div style={{ fontSize: 11, color: '#DC2626', marginBottom: 4 }}>✕ Vorschlag abgelehnt: „{myProposal.ablehnungsGrund}"</div>
                                <button onClick={() => void onProposalsChange(proposals.filter(p => p.id !== myProposal.id))}
                                  style={{ fontSize: 11, color: '#888', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>Verstanden</button>
                              </div>
                            )
                          }
                          if (myProposal) {
                            return (
                              <div style={{ borderTop: '1px solid #f5f5f5', padding: '5px 12px 6px', fontSize: 11, color: '#92400E' }}>
                                ⏳ Vorschlag „{myProposal.newGericht}" wartet auf Bestätigung
                              </div>
                            )
                          }
                          const isOpen = gerichtVorschlagKey === pKey
                          return (
                            <div style={{ borderTop: '1px solid #f5f5f5' }}>
                              <button
                                onClick={() => { setGerichtVorschlagKey(isOpen ? null : pKey); setGerichtVorschlagText('') }}
                                style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isOpen ? '#1D9E75' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                              >✏️ Gericht vorschlagen</button>
                              {isOpen && (
                                <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
                                  <div style={{ fontSize: 10, color: '#92400E', padding: '2px 0 6px' }}>⏳ Vorschlag geht an {personNames[wochenchef]}</div>
                                  <div style={{ display: 'flex', gap: 6 }}>
                                    <input
                                      value={gerichtVorschlagText}
                                      onChange={ev => setGerichtVorschlagText(ev.target.value)}
                                      onKeyDown={ev => ev.key === 'Enter' && void submitGerichtProposal(tag, slot, gerichtVorschlagText)}
                                      placeholder="Neues Gericht …"
                                      style={{ flex: 1, border: '1px solid #e5e7eb', borderRadius: 7, padding: '5px 9px', fontSize: 12, outline: 'none', background: 'white' }}
                                    />
                                    <button
                                      onClick={() => void submitGerichtProposal(tag, slot, gerichtVorschlagText)}
                                      disabled={!gerichtVorschlagText.trim() || saving}
                                      style={{ padding: '5px 12px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer', opacity: !gerichtVorschlagText.trim() ? 0.5 : 1 }}
                                    >Vorschlagen</button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })()}
                        {(() => {
                          const pKey = `${tag}-${slot}`
                          const isKochOpen = kochPanelKey === pKey
                          const portionen = restPortionen[pKey] ?? 1
                          return (
                            <div style={{ borderTop: '1px solid #f5f5f5' }}>
                              <button
                                onClick={() => toggleKochPanel(pKey)}
                                style={{ width: '100%', padding: '8px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isKochOpen ? '#1D9E75' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                              >
                                🍳 Fertig gekocht?
                              </button>
                              {isKochOpen && (
                                <div style={{ padding: '0 12px 12px', background: '#fafafa' }}>
                                  {WOCHENTAGE.indexOf(tag) <= todayWocheIdx && slotAnwesend.includes(currentUser) && (
                                    <div style={{ marginBottom: 10 }}>
                                      <div style={{ fontSize: 10, color: '#888', marginBottom: 4 }}>⭐ Wie war's? (deine Bewertung)</div>
                                      {(() => {
                                        const myRating = dishRatings.find(r => r.gerName.toLowerCase() === e.gericht.toLowerCase() && r.member === currentUser)?.sterne ?? 0
                                        const avg = computeRatingAvg(dishRatings, e.gericht)
                                        const rKey = `${e.tag}-${e.slot}-${e.gericht}`
                                        const isEditing = ratingEditKey === rKey
                                        return (
                                          <>
                                            {myRating > 0 && !isEditing ? (
                                              <div
                                                onClick={() => setRatingEditKey(rKey)}
                                                style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}
                                              >
                                                <span style={{ fontSize: 11, color: '#555' }}>Deine Bewertung:</span>
                                                <span style={{ fontSize: 18, letterSpacing: -1 }}>{'★'.repeat(myRating)}</span>
                                                {avg && <span style={{ fontSize: 10, color: '#888', marginLeft: 2 }}>{fmtAvg(avg.avg, avg.count)}</span>}
                                                <span style={{ fontSize: 10, color: '#bbb', marginLeft: 2 }}>antippen zum Ändern</span>
                                              </div>
                                            ) : (
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                                              {[1,2,3,4,5].map(s => (
                                                <button key={s}
                                                  onClick={() => { onRateGericht?.(e.gericht, s, currentUser, getMeal(mealsData, e.tag, e.slot, e.gericht)); setRatingEditKey(null) }}
                                                  style={{ fontSize: 20, background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', lineHeight: 1, color: s <= myRating ? '#F59E0B' : '#d1d5db' }}>★</button>
                                              ))}
                                              {avg && <span style={{ fontSize: 10, color: '#888', marginLeft: 4 }}>{fmtAvg(avg.avg, avg.count)}</span>}
                                            </div>
                                            )}
                                            {(canEditSettings || currentUser === wochenchef) && slotAnwesend
                                              .filter(m => m !== currentUser && !memberStatuses.find(s => s.kuerzel === m)?.isLinked)
                                              .map(m => {
                                                const mName = personNames[m] ?? m
                                                const mRating = dishRatings.find(r => r.gerName.toLowerCase() === e.gericht.toLowerCase() && r.member === m)?.sterne ?? 0
                                                return (
                                                  <div key={m} style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 6 }}>
                                                    <span style={{ fontSize: 10, color: '#888', minWidth: 38, flexShrink: 0 }}>{mName}:</span>
                                                    {[1,2,3,4,5].map(s => (
                                                      <button key={s}
                                                        onClick={() => onRateGericht?.(e.gericht, s, m, getMeal(mealsData, e.tag, e.slot, e.gericht))}
                                                        style={{ fontSize: 16, background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px', lineHeight: 1, color: s <= mRating ? '#F59E0B' : '#d1d5db' }}>★</button>
                                                    ))}
                                                  </div>
                                                )
                                              })
                                            }
                                          </>
                                        )
                                      })()}
                                      <div style={{ borderBottom: '1px solid #e8e8e8', marginTop: 8, marginBottom: 10 }} />
                                    </div>
                                  )}
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                                    <span style={{ fontSize: 11, color: '#888' }}>Übrig geblieben?</span>
                                    <button
                                      onClick={() => setRestPortionen(prev => ({ ...prev, [pKey]: Math.max(1, (prev[pKey] ?? 1) - 1) }))}
                                      style={{ width: 36, height: 36, borderRadius: 8, border: '1px solid #ddd', background: 'white', fontSize: 16, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                                    >−</button>
                                    <span style={{ fontSize: 14, fontWeight: 600, minWidth: 20, textAlign: 'center' }}>{portionen}</span>
                                    <button
                                      onClick={() => setRestPortionen(prev => ({ ...prev, [pKey]: (prev[pKey] ?? 1) + 1 }))}
                                      style={{ width: 36, height: 36, borderRadius: 8, border: '1px solid #ddd', background: 'white', fontSize: 16, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                                    >+</button>
                                    <span style={{ fontSize: 11, color: '#aaa' }}>Portion{portionen !== 1 ? 'en' : ''}</span>
                                  </div>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                    <button
                                      onClick={() => handleMorgenEinplanen(tag, slot, e)}
                                      style={{ padding: '11px 12px', border: '1px solid #e5e7eb', borderRadius: 8, background: 'white', fontSize: 12, color: '#333', cursor: 'pointer', textAlign: 'left' }}
                                    >🍱 Morgen einplanen</button>
                                    <button
                                      onClick={() => handleEinfrieren(tag, slot, e)}
                                      style={{ padding: '11px 12px', border: '1px solid #e5e7eb', borderRadius: 8, background: 'white', fontSize: 12, color: '#333', cursor: 'pointer', textAlign: 'left' }}
                                    >❄️ Einfrieren</button>
                                    <button
                                      onClick={() => setKochPanelKey(null)}
                                      style={{ padding: '11px 12px', border: '1px solid #e5e7eb', borderRadius: 8, background: 'white', fontSize: 12, color: '#888', cursor: 'pointer', textAlign: 'left' }}
                                    >✕ Kein Rest</button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )
                        })()}
                        {renderSchnellaktion(tag, slot, e)}
                      </div>
                    )
                  })}
                </div>
              )
            })}
            </>
          )}
          {canEditWeek(currentUser, 'cw') && !planConfirmed && (
            <button className="btn soft" style={{ marginTop: 8 }} onClick={() => startPlanning()}>
              🔄 {weekPlan.length > 0 ? 'Neu planen' : 'Woche planen'}
            </button>
          )}

          {/* ── Nächste Woche ────────────────────────────────────────── */}
          {planConfirmed && (() => {
            const nextMonday = nextWeekStart || getNextMondayIso()
            const nwKw = getKW(nextMonday)
            const nwRange = getWeekRange(nextMonday)
            const nwChef = nextWeekData?.wochenchef
            const nwPlan = nextWeekData?.plan ?? []
            const nwMeals = nextWeekData?.mealsData ?? {}
            const nwConfirmed = nextWeekData?.planConfirmed ?? false
            const isNwChef = canEditWeek(currentUser, 'nw')
            const nwEffectivePlanWE = defaultPlanWE
            const nwDays = (nwEffectivePlanWE ? WOCHENTAGE : WOCHENTAGE.slice(0, 5)).filter(t => nwPlan.some(e => e.tag === t))
            const nwWishes = nextWeekData?.wishes ?? []
            const myNwWish = nwWishes.find(w => w.person === currentUser)
            const autoExpand = nwConfirmed || !!nwPendingPlan || nwPlanLoading
            const expanded = nwExpanded || autoExpand

            return (
              <div style={{ marginTop: 20, borderRadius: 10, border: '1px solid #E5E7EB', overflow: 'hidden' }}>
                {/* Compact header */}
                <button
                  onClick={() => setNwExpanded(v => !v)}
                  style={{ width: '100%', padding: '9px 12px', display: 'flex', alignItems: 'center', gap: 8, background: nwConfirmed ? '#F0FAF5' : '#F8FAFC', border: 'none', cursor: 'pointer', textAlign: 'left' }}
                >
                  <span style={{ fontSize: 11, fontWeight: 700, color: nwConfirmed ? '#085041' : '#374151', flex: 1 }}>
                    📅 Nächste Woche · KW {nwKw} · {nwRange}
                  </span>
                  {nwChef && (
                    <span style={{ fontSize: 10, color: nwConfirmed ? '#0F6E56' : '#6B7280', background: nwConfirmed ? '#B2DFCC' : '#E5E7EB', borderRadius: 10, padding: '2px 7px', fontWeight: 600 }}>
                      {nwConfirmed ? '✓ freigegeben' : '∘ nicht freigegeben'}
                    </span>
                  )}
                  <span style={{ fontSize: 12, color: '#aaa' }}>{expanded ? '▲' : '▼'}</span>
                </button>

                {expanded && (
                  <div style={{ borderTop: '1px solid #E5E7EB' }}>
                    {/* Wochenchef-Zeile */}
                    <div style={{ padding: '8px 12px', background: '#f9fafb', borderBottom: nwChefPickerOpen ? 'none' : '1px solid #f0f0f0' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11, color: '#888' }}>Wochenchef:</span>
                        <span style={{ fontSize: 11, fontWeight: 700, color: nwChef ? (CFG[nwChef]?.c ?? '#333') : '#bbb' }}>
                          {nwChef ? personNames[nwChef] : '— noch nicht festgelegt'}
                        </span>
                        {nwChef && (nextWeekData as NextWeekData | null)?.wochenchefAutoAssigned && (
                          <span style={{ fontSize: 10, color: '#1D9E75' }}>(von Rémy festgelegt)</span>
                        )}
                        {nwChef && memberStatuses.length > 0 && memberStatuses.find(s => s.kuerzel === nwChef)?.isLinked !== true && (
                          <span style={{ fontSize: 10, color: '#92400E' }}>(kein Konto)</span>
                        )}
                        {canEditSettings && (
                          <button onClick={() => setNwChefPickerOpen(o => !o)}
                            style={{ marginLeft: 'auto', fontSize: 11, color: '#1D9E75', border: 'none', background: 'none', cursor: 'pointer', padding: '0 2px' }}>
                            ✏️ Ändern
                          </button>
                        )}
                      </div>
                      {nwChefPickerOpen && canEditSettings && (
                        <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', paddingBottom: 4, borderBottom: '1px solid #f0f0f0' }}>
                          {activeMembers.map(m => {
                            const cc = CFG[m.id] ?? Object.values(CFG)[0]
                            const isSelected = nwChef === m.id
                            return (
                              <button key={m.id}
                                onClick={() => {
                                  setNwChefPickerOpen(false)
                                  const mon = nextWeekStart ?? getNextMondayIso()
                                  void onNextWeekDataChange?.({ wochenchef: m.id as Chef, wochenchefAutoAssigned: false }, mon)
                                }}
                                style={{ flex: 1, minWidth: 60, padding: '8px 4px', borderRadius: 10, textAlign: 'center', cursor: 'pointer', border: `2px solid ${isSelected ? cc.c : '#e5e7eb'}`, background: isSelected ? cc.bg : 'white' }}>
                                <div style={{ fontSize: 12, fontWeight: 700, color: isSelected ? cc.c : '#333' }}>{m.name}</div>
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>

                    {/* Anwesenheit nächste Woche */}
                    <div style={{ borderBottom: '1px solid #f0f0f0' }}>
                      <button
                        onClick={() => setNwAttendanceOpen(o => !o)}
                        style={{ width: '100%', padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left' }}
                      >
                        <span style={{ flex: 1, fontSize: 11, fontWeight: 600, color: '#374151' }}>
                          👥 Anwesenheit · KW {nwKw} · {nwRange}
                        </span>
                        {(() => {
                          const nwAttConf = nextWeekData?.attendanceConfirmed ?? []
                          const allIds = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
                          const count = nwAttConf.filter(c => allIds.includes(c)).length
                          return count > 0
                            ? <span style={{ fontSize: 10, color: '#1D9E75', fontWeight: 700 }}>{count}/{allIds.length} ✓</span>
                            : null
                        })()}
                        <span style={{ fontSize: 12, color: '#aaa' }}>{nwAttendanceOpen ? '▲' : '▼'}</span>
                      </button>
                      {nwAttendanceOpen && (
                        <div style={{ padding: '0 12px 10px' }}>
                          {(members.length ? members : DEFAULT_MEMBERS).map(member => {
                            const chef = member.id as Chef
                            const isMine = chef === currentUser
                            const nwAttConf = nextWeekData?.attendanceConfirmed ?? []
                            const isNwConfirmed = nwAttConf.includes(chef)
                            const canEditNw = isMine && !isNwConfirmed
                            const cc = CFG[chef] ?? Object.values(CFG)[0]
                            const displayDays = nwEffectivePlanWE ? WOCHENTAGE : WOCHENTAGE.slice(0, 5)
                            return (
                              <div key={chef} style={{ borderRadius: 10, border: `1px solid ${isMine ? '#B2DFCC' : '#e5e7eb'}`, marginBottom: 8, overflow: 'hidden' }}>
                                <div style={{ padding: '6px 10px', background: isMine ? '#F0FAF5' : '#f9fafb', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center' }}>
                                  <span style={{ flex: 1, fontSize: 11, fontWeight: 700, color: cc.c }}>{member.name}{isMine ? ' · du' : ''}</span>
                                  {isNwConfirmed
                                    ? <span style={{ fontSize: 10, color: '#1D9E75', fontWeight: 700 }}>✓ bestätigt</span>
                                    : <span style={{ fontSize: 10, color: '#aaa' }}>ausstehend</span>
                                  }
                                </div>
                                <div style={{ padding: '6px 10px', overflowX: 'auto' }}>
                                  <div style={{ display: 'flex', gap: 4, minWidth: 'max-content' }}>
                                    <div style={{ width: 20, flexShrink: 0 }}>
                                      <div style={{ height: 14 }} />
                                      <div style={{ height: 26, lineHeight: '26px', fontSize: 10, color: '#aaa', textAlign: 'center' }}>☀</div>
                                      <div style={{ height: 26, lineHeight: '26px', fontSize: 10, color: '#aaa', textAlign: 'center' }}>🌙</div>
                                    </div>
                                    {displayDays.map(tag => {
                                      const mitOn = getNwSlotAnwesend(tag, 'Mittag').includes(chef)
                                      const abdOn = getNwSlotAnwesend(tag, 'Abend').includes(chef)
                                      return (
                                        <div key={tag} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                                          <span style={{ fontSize: 9, color: '#bbb', height: 14, lineHeight: '14px', textAlign: 'center' }}>{tag.slice(0, 2)}</span>
                                          <button
                                            onClick={() => canEditNw && toggleNwSlotAttendance(tag, 'Mittag', chef)}
                                            disabled={!canEditNw}
                                            style={{ width: 26, height: 26, borderRadius: 5, border: `1px solid ${mitOn ? cc.c : '#ddd'}`, background: mitOn ? cc.bg : 'white', cursor: canEditNw ? 'pointer' : 'default', fontSize: 9, color: mitOn ? cc.c : 'transparent', fontWeight: 700, opacity: canEditNw ? 1 : 0.4 }}
                                          >✓</button>
                                          <button
                                            onClick={() => canEditNw && toggleNwSlotAttendance(tag, 'Abend', chef)}
                                            disabled={!canEditNw}
                                            style={{ width: 26, height: 26, borderRadius: 5, border: `1px solid ${abdOn ? cc.c : '#ddd'}`, background: abdOn ? cc.bg : 'white', cursor: canEditNw ? 'pointer' : 'default', fontSize: 9, color: abdOn ? cc.c : 'transparent', fontWeight: 700, opacity: canEditNw ? 1 : 0.4 }}
                                          >✓</button>
                                        </div>
                                      )
                                    })}
                                  </div>
                                  {isMine && (
                                    <button
                                      onClick={() => {
                                        const conf = nextWeekData?.attendanceConfirmed ?? []
                                        const mon = nextWeekStart ?? getNextMondayIso()
                                        onNextWeekDataChange?.(
                                          { attendanceConfirmed: isNwConfirmed ? conf.filter(c => c !== chef) : [...conf, chef] },
                                          mon
                                        )
                                      }}
                                      style={{ marginTop: 8, width: '100%', padding: '6px', border: 'none', borderRadius: 7, background: isNwConfirmed ? '#E1F5EE' : '#1D9E75', color: isNwConfirmed ? '#0F6E56' : 'white', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}
                                    >
                                      {isNwConfirmed ? '✏️ Anwesenheit neu eintragen' : 'Meine Anwesenheit bestätigen'}
                                    </button>
                                  )}
                                  {!isMine && (
                                    <div style={{ marginTop: 6, fontSize: 10, color: '#bbb', textAlign: 'center' }}>
                                      Nur {member.name} kann das ändern
                                    </div>
                                  )}
                                </div>
                              </div>
                            )
                          })}
                          {(() => {
                            const nwAttConf = nextWeekData?.attendanceConfirmed ?? []
                            const allIds = (members.length ? members : DEFAULT_MEMBERS).map(m => m.id as Chef)
                            const count = nwAttConf.filter(c => allIds.includes(c)).length
                            return (
                              <div style={{ textAlign: 'center', fontSize: 11, color: count < allIds.length ? '#92400E' : '#0F6E56' }}>
                                {count < allIds.length ? '⚠️' : '✅'} {count} von {allIds.length} bestätigt
                              </div>
                            )
                          })()}
                        </div>
                      )}
                    </div>

                    {/* Loading */}
                    {nwPlanLoading && (
                      <div style={{ textAlign: 'center', padding: '28px 16px' }}>
                        <div style={{ fontSize: 36, marginBottom: 10 }}>🐀</div>
                        <div style={{ fontSize: 14, fontWeight: 700, color: '#085041', marginBottom: 6 }}>Rémy plant die nächste Woche…</div>
                        <div style={{ background: '#e5e7eb', borderRadius: 999, height: 8, overflow: 'hidden', margin: '0 8px 6px' }}>
                          <div style={{ background: 'linear-gradient(90deg, #1D9E75, #25c691)', height: '100%', borderRadius: 999, width: `${nwPlanProgress}%`, transition: 'width 0.15s ease-out' }} />
                        </div>
                        <div style={{ fontSize: 11, color: '#bbb' }}>{Math.round(nwPlanProgress)} %</div>
                      </div>
                    )}
                    {/* Error state */}
                    {nwPlanError && !nwPlanLoading && !nwPendingPlan && (
                      <div style={{ margin: '8px 12px', padding: '10px 12px', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8 }}>
                        <div style={{ fontSize: 12, color: '#991B1B', fontWeight: 600, marginBottom: 4 }}>⚠️ Planung fehlgeschlagen</div>
                        <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 8 }}>{nwPlanErrorCode ? codeToHuman(nwPlanErrorCode) : 'Rémy hatte Probleme. Bitte nochmal versuchen.'}</div>
                        <button onClick={() => { setNwPlanError(false); generateNwPlan() }}
                          style={{ padding: '6px 12px', border: 'none', borderRadius: 6, background: '#1D9E75', color: 'white', fontSize: 12, cursor: 'pointer' }}>
                          🔄 Nochmal versuchen
                        </button>
                      </div>
                    )}

                    {/* Entwurf-Hinweis für nicht-berechtigte Nutzer */}
                    {!nwPlanLoading && !nwPendingPlan && nextWeekData?.isDraft === true && !canSeeDraft && (
                      <div style={{ padding: '10px 12px', fontSize: 11, color: '#6B7280', fontStyle: 'italic' }}>
                        📝 Nächste Woche wird gerade geplant
                      </div>
                    )}

                    {/* Pending plan (Rémy's suggestion) */}
                    {!nwPlanLoading && nwPendingPlan && (
                      <div style={{ padding: '10px 12px' }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: '#085041', marginBottom: 8 }}>Rémy schlägt vor:</div>
                        {(nwEffectivePlanWE ? WOCHENTAGE : WOCHENTAGE.slice(0, 5)).map(tag => {
                          const mittag = nwPendingPlan.find(e => e.tag === tag && e.slot === 'Mittag')
                          const abend = nwPendingPlan.find(e => e.tag === tag && e.slot === 'Abend')
                          if (!mittag && !abend) return null
                          return (
                            <div key={tag} style={{ borderRadius: 8, border: '1px solid #e5e7eb', marginBottom: 8, overflow: 'hidden' }}>
                              <div style={{ padding: '5px 10px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0', fontSize: 10, fontWeight: 700, color: '#666', textTransform: 'uppercase', letterSpacing: '.5px' }}>{tag}<span style={{ textTransform: 'none', fontWeight: 400, letterSpacing: 0, color: '#aaa' }}>, {getTagDate(nextMonday, tag)}</span></div>
                              {[mittag, abend].filter(Boolean).map(e => {
                                const nwpKey = `${e!.tag}-${e!.slot}`
                                const isNwpSwapSource = nwPendingSwapSource?.tag === e!.tag && nwPendingSwapSource?.slot === e!.slot
                                const isNwpSwapMode = !!nwPendingSwapSource
                                const isNwpEditing = nwGerichtEditKey === nwpKey && !isNwpSwapMode
                                const nwpStockItems = [...freezerItems, ...pantryItems]
                                return (
                                  <div key={nwpKey} style={{ borderTop: '1px solid #f0f0f0', background: isNwpSwapSource ? '#E1F5EE' : isNwpSwapMode ? '#f9fff9' : 'transparent' }}>
                                    <div style={{ padding: '6px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>
                                      <SlotPill slot={e!.slot} />
                                      {nwSlotLoading === nwpKey ? (
                                        <span style={{ fontSize: 11, color: '#aaa', flex: 1 }}>🐀 wird neu geplant…</span>
                                      ) : (
                                        <>
                                          <span style={{ fontSize: 16 }}>{e!.emoji}</span>
                                          <div onClick={() => !isNwpSwapMode && openNwPendingRecipe(e!.gericht, e!.emoji, e!.tag, e!.slot)} style={{ flex: 1, cursor: isNwpSwapMode ? 'default' : 'pointer' }}>
                                            <div style={{ fontSize: 12, fontWeight: 600, color: '#111', display: 'flex', alignItems: 'center', gap: 4 }}>
                                              {e!.gericht}<span style={{ fontSize: 10, color: '#bbb' }}>›</span>
                                              {e!.mahlzeitTyp === 'leicht' && <span style={{ fontSize: 9, background: '#EEF2FF', color: '#4338CA', borderRadius: 4, padding: '1px 5px', fontWeight: 600 }}>leicht</span>}
                                              {getRecipeAllergenWarningsForEntry(nwPendingMeals[e!.gericht], e!).length > 0 && (
                                                <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, borderRadius: '50%', background: '#EF4444', color: 'white', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>!</span>
                                              )}
                                            </div>
                                            {(() => {
                                              const rezept = nwPendingMeals[e!.gericht]
                                              const ersetzt = getErsetzteFromZutaten(rezept?.zutaten, normalizeEigenesEssen(e!.eigenesEssen))
                                              const warnings = getRecipeAllergenWarningsForEntry(rezept, e!)
                                              const eKey = `nwpending-${e!.tag}-${e!.slot}`
                                              const isExp = expandedAllergenKeys.has(eKey)
                                              return (
                                                <>
                                                  {warnings.length > 0 && (
                                                    <div style={{ fontSize: 10, color: '#991B1B', marginTop: 1 }}>⚠️ ungelöst: {warnings.join(' · ')}</div>
                                                  )}
                                                  {ersetzt.length > 0 && (
                                                    <div style={{ marginTop: 1 }}>
                                                      <span role="button" onClick={ev => { ev.stopPropagation(); setExpandedAllergenKeys(prev => { const n = new Set(prev); if (n.has(eKey)) n.delete(eKey); else n.add(eKey); return n }) }} style={{ fontSize: 10, color: '#D97706', cursor: 'pointer' }}>
                                                        🔸 angepasst für {extractPersonNames(ersetzt)} {isExp ? '▾' : '▸'}
                                                      </span>
                                                      {isExp && <div style={{ fontSize: 10, color: '#888', marginTop: 1 }}>{formatErsetzteZutatenKurz(ersetzt)}</div>}
                                                    </div>
                                                  )}
                                                </>
                                              )
                                            })()}
                                            {(() => {
                                              const prefix = `${e!.tag} ${e!.slot === 'Mittag' ? '☀️' : '🌙'}: `
                                              const ergs = (nextWeekData?.wishes ?? []).filter(w => w.text.startsWith(prefix))
                                              if (!ergs.length) return null
                                              const txt = ergs.map(w => w.text.slice(prefix.length)).join(', ')
                                              return <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>✏️ angepasst: {txt.length > 35 ? txt.slice(0, 35) + '…' : txt}</div>
                                            })()}
                                          </div>
                                          <span style={{ fontSize: 10, color: '#bbb' }}>{e!.minuten} min</span>
                                          {!isNwpSwapMode && (
                                            <button onClick={() => handleNwPendingSwapStart(e!.tag, e!.slot, e!)}
                                              style={{ border: '1px solid #ddd', borderRadius: 6, padding: '2px 6px', fontSize: 11, cursor: 'pointer', background: 'none', color: '#555', flexShrink: 0 }}>↔</button>
                                          )}
                                          {isNwpSwapSource && (
                                            <button onClick={handleNwPendingSwapCancel} style={{ fontSize: 10, color: '#B91C1C', fontWeight: 700, background: 'none', border: 'none', cursor: 'pointer', flexShrink: 0 }}>✕</button>
                                          )}
                                          {isNwpSwapMode && !isNwpSwapSource && (
                                            <button onClick={() => swapNwPendingSlots(e!.tag, e!.slot)}
                                              style={{ border: '1px solid #B2DFCC', borderRadius: 6, padding: '2px 6px', fontSize: 10, cursor: 'pointer', background: '#E1F5EE', color: '#0F6E56', fontWeight: 700, flexShrink: 0 }}>↔ Tauschen</button>
                                          )}
                                          {!isNwpSwapMode && (
                                            <button
                                              onClick={() => { if (isNwpEditing) { setNwGerichtEditKey(null); setNwMealSubMode(null) } else { setNwGerichtEditKey(nwpKey); setNwMealSubMode(null) } }}
                                              disabled={nwSlotLoading !== null}
                                              style={{ width: 28, height: 28, border: 'none', borderRadius: 6, background: isNwpEditing ? '#E1F5EE' : 'transparent', cursor: 'pointer', fontSize: 14, color: isNwpEditing ? '#1D9E75' : '#ccc', flexShrink: 0, opacity: nwSlotLoading !== null ? 0.3 : 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>✏️</button>
                                          )}
                                        </>
                                      )}
                                    </div>
                                    {isNwpEditing && (
                                      <div style={{ padding: '6px 10px 8px', background: '#f9f9f9', borderTop: '1px solid #f0f0f0', display: 'flex', flexDirection: 'column', gap: 6 }}>
                                        {gerichtAendernPanel({
                                          subMode: nwMealSubMode,
                                          setSubMode: setNwMealSubMode,
                                          textInput: nwManualDish,
                                          setTextInput: setNwManualDish,
                                          manualTyp: nwManualDishTyp,
                                          setManualTyp: setNwManualDishTyp,
                                          stockItems: nwpStockItems,
                                          remyBusy: nwSlotLoading === nwpKey,
                                          anyBusy: nwSlotLoading !== null && nwSlotLoading !== nwpKey,
                                          currentTyp: e!.mahlzeitTyp as 'leicht' | 'normal' | undefined,
                                          onRemy: () => replanNwPendingSlot(e!.tag, e!.slot),
                                          onTypToggle: () => replanNwPendingSlot(e!.tag, e!.slot, e!.mahlzeitTyp === 'leicht' ? 'normal' : 'leicht'),
                                          onApplyManual: (name, typ?) => applyNwPendingManualDish(e!.tag, e!.slot, name),
                                          bookConfirm: pendingBookConfirm,
                                          rezeptbuchEntries,
                                          eigenMembers: activeMembers.map(m => ({ id: m.id, name: m.name, allergien: m.allergien ?? [] })),
                                          eigenNorm: normalizeEigenesEssen(e!.eigenesEssen),
                                          eigenSelectedPerson: nwMealEigenPerson,
                                          setEigenSelectedPerson: setNwMealEigenPerson,
                                          onApplyEigen: (personId, text) => applyNwPendingEigen(e!.tag, e!.slot, personId, text),
                                          onClearEigen: (personId) => clearNwPendingEigen(e!.tag, e!.slot, personId),
                                          onApplyStock: (name, emoji) => applyNwPendingStockItem(e!.tag, e!.slot, name, emoji),
                                          onApplyErgaenzung: (text) => { void applyNwErgaenzung(e!.tag, e!.slot, text); setNwMealErgSaved(true); setTimeout(() => setNwMealErgSaved(false), 2500) },
                                          flash: nwMealErgSaved,
                                          onOpenRezeptbuch: () => setRezeptbuchSelect({
                                            tag: e!.tag, slot: e!.slot as 'Mittag' | 'Abend',
                                            applyFn: (sel) => {
                                              setNwPendingPlan(prev => prev ? prev.map(p => p.tag === e!.tag && p.slot === e!.slot ? { ...p, gericht: sel.gericht, emoji: sel.emoji, minuten: sel.minuten, quelle: 'rezeptbuch' } : p) : null)
                                              setNwPendingMeals(prev => ({ ...prev, [sel.gericht]: sel.rezept, [mealsKey(e!.tag, e!.slot as 'Mittag' | 'Abend')]: sel.rezept }))
                                              setNwGerichtEditKey(null); setNwMealSubMode(null); setNwManualDish('')
                                            },
                                          }),
                                        })}
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )
                        })}
                        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                          <button className="btn primary" onClick={festmachenNwPlan} disabled={nwSaving} style={{ fontSize: 12 }}>
                            {nwSaving ? '⏳…' : '✅ Plan festmachen'}
                          </button>
                          <button onClick={() => { setNwPendingPlan(null); setNwPendingMeals({}); const mon = nextWeekStart ?? getNextMondayIso(); void onNextWeekDataChange?.({ plan: [], mealsData: {}, isDraft: false }, mon) }} style={{ padding: '10px 14px', border: '1px solid #ddd', borderRadius: 8, background: 'white', fontSize: 12, cursor: 'pointer', color: '#666' }}>✕</button>
                        </div>
                      </div>
                    )}


                    {/* After confirmation: full day view */}
                    {!nwPlanLoading && !nwPendingPlan && nwConfirmed && nwDays.map(tag => {
                      const mittag = nwPlan.find(e => e.tag === tag && e.slot === 'Mittag')
                      const abend = nwPlan.find(e => e.tag === tag && e.slot === 'Abend')
                      if (!mittag && !abend) return null
                      return (
                        <div key={tag} style={{ borderTop: '1px solid #f0f0f0' }}>
                          <div style={{ padding: '7px 12px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center' }}>
                            <span style={{ flex: 1, fontSize: 11, fontWeight: 700, color: '#666', textTransform: 'uppercase', letterSpacing: '.5px' }}>{tag}<span style={{ textTransform: 'none', fontWeight: 400, letterSpacing: 0, color: '#aaa' }}>, {getTagDate(nextMonday, tag)}</span>{tag === tomorrowNW && <span style={{ textTransform: 'none', letterSpacing: 0, color: '#1D9E75', fontWeight: 600 }}> (morgen)</span>}</span>
                          </div>
                          {([mittag, abend] as const).map(e => {
                            if (!e) return null
                            const slot = e.slot
                            const nwKey = `nw-${tag}-${slot}`
                            const isNwEditing = nwEditMealKey === nwKey
                            const nwIsSwapSource = nwSwapSource?.tag === tag && nwSwapSource?.slot === slot
                            const nwIsSwapMode = !!nwSwapSource
                            return (
                              <div key={slot} style={{ borderTop: '1px solid #f0f0f0', background: nwIsSwapSource ? '#E1F5EE' : nwIsSwapMode ? '#f9fff9' : 'transparent' }}>
                                <div style={{ padding: '8px 12px 3px', display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <SlotPill slot={slot} />
                                  <span
                                    onClick={(isNwChef && !nwIsSwapMode) ? () => { setNwEditMealKey(isNwEditing ? null : nwKey); setNwMealSubMode(null); setNwManualDish('') } : undefined}
                                    style={{ fontSize: 11, color: '#555', cursor: (isNwChef && !nwIsSwapMode) ? 'pointer' : 'default', textDecoration: (isNwChef && !nwIsSwapMode) ? 'underline' : 'none', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
                                  >Koch: {personNames[e.chef]}</span>
                                  {!nwIsSwapMode && (
                                    <button
                                      onClick={() => handleNwSwapStart(tag, slot, e)}
                                      style={{ marginLeft: 'auto', fontSize: 10, color: '#555', background: 'none', border: '1px solid #ddd', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', lineHeight: 1.4 }}
                                    >↔</button>
                                  )}
                                  {nwIsSwapSource && (
                                    <button onClick={handleNwSwapCancel} style={{ marginLeft: 'auto', fontSize: 10, color: '#B91C1C', fontWeight: 700, background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px' }}>✕ Abbrechen</button>
                                  )}
                                  {nwIsSwapMode && !nwIsSwapSource && (
                                    <button
                                      onClick={() => handleNwSwapSelectTarget(tag, slot, e)}
                                      style={{ marginLeft: 'auto', fontSize: 10, color: '#1D9E75', background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', fontWeight: 700 }}
                                    >↔ Hier tauschen</button>
                                  )}
                                </div>
                                {isNwEditing && isNwChef && !nwIsSwapMode && (
                                  <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
                                    <ChefPicker current={e.chef} onSelect={chef => { changeNwChef(tag, slot, chef); setNwEditMealKey(null) }} personNames={personNames} members={members} />
                                  </div>
                                )}
                                {(isNwChef || canEditSettings) && !nwIsSwapMode && !nwMoveSource && (() => {
                                  const gKey = nwKey
                                  const isNwGerichtOpen = nwGerichtEditKey === gKey
                                  const stockItems = [...freezerItems, ...pantryItems]
                                  return (
                                    <div style={{ borderTop: '1px solid #f5f5f5' }}>
                                      <button
                                        onClick={() => { if (isNwGerichtOpen) { setNwGerichtEditKey(null); setNwMealSubMode(null) } else { setNwGerichtEditKey(gKey); setNwEditMealKey(null); setNwMealSubMode(null) } }}
                                        style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isNwGerichtOpen ? '#1D9E75' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                                      >✏️ Gericht ändern</button>
                                      {isNwGerichtOpen && (
                                        <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
                                          {gerichtAendernPanel({
                                            subMode: nwMealSubMode,
                                            setSubMode: setNwMealSubMode,
                                            textInput: nwManualDish,
                                            setTextInput: setNwManualDish,
                                            manualTyp: nwManualDishTyp,
                                            setManualTyp: setNwManualDishTyp,
                                            stockItems,
                                            remyBusy: nwSlotLoading === `${tag}-${slot}`,
                                            anyBusy: nwSlotLoading !== null && nwSlotLoading !== `${tag}-${slot}`,
                                            currentTyp: e.mahlzeitTyp as 'leicht' | 'normal' | undefined,
                                            onRemy: () => replanNwSlot(tag, slot),
                                            onTypToggle: () => replanNwSlot(tag, slot, e.mahlzeitTyp === 'leicht' ? 'normal' : 'leicht'),
                                            onApplyManual: (name, typ?) => applyNwManualDish(tag, slot, name, typ),
                                            bookConfirm: pendingBookConfirm,
                                            rezeptbuchEntries,
                                            eigenMembers: activeMembers.map(m => ({ id: m.id, name: m.name, allergien: m.allergien ?? [] })),
                                            eigenNorm: normalizeEigenesEssen(e.eigenesEssen),
                                            eigenSelectedPerson: nwMealEigenPerson,
                                            setEigenSelectedPerson: setNwMealEigenPerson,
                                            onApplyEigen: (personId, text) => applyNwEigen(tag, slot, personId, text),
                                            onClearEigen: (personId) => clearNwEigen(tag, slot, personId),
                                            onApplyStock: (name, emoji) => applyNwStockItem(tag, slot, name, emoji),
                                            onApplyErgaenzung: (text) => { void applyNwErgaenzung(tag, slot, text); setNwMealErgSaved(true); setTimeout(() => setNwMealErgSaved(false), 2500) },
                                            flash: nwMealErgSaved,
                                            onOpenRezeptbuch: () => setRezeptbuchSelect({
                                              tag, slot: slot as 'Mittag' | 'Abend',
                                              applyFn: (sel) => {
                                                if (!onNextWeekDataChange || !nextWeekData?.plan) return
                                                const nextMonday = nextWeekStart ?? getNextMondayIso()
                                                const oldE = nextWeekData.plan.find(p => p.tag === tag && p.slot === slot)
                                                const newPlan = nextWeekData.plan.map(p => p.tag === tag && p.slot === slot ? { ...p, gericht: sel.gericht, emoji: sel.emoji, minuten: sel.minuten, quelle: 'rezeptbuch' } : p)
                                                const newMeals = { ...(nextWeekData.mealsData ?? {}), [sel.gericht]: sel.rezept, [mealsKey(tag, slot as 'Mittag' | 'Abend')]: sel.rezept }
                                                const toSave: Partial<import('../lib/state').NextWeekData> = { plan: newPlan, mealsData: newMeals }
                                                if ((nextWeekData.planConfirmed ?? false) && oldE && oldE.gericht !== sel.gericht) {
                                                  const { list: withoutOld } = removeShoppingItemsForDish(nextWeekData.shoppingList ?? [], tag, slot as 'Mittag' | 'Abend', oldE.gericht, false)
                                                  const newEntry = { ...oldE, gericht: sel.gericht, emoji: sel.emoji }
                                                  toSave.shoppingList = [...withoutOld, ...generateItemsForEntry(newEntry, { [sel.gericht]: sel.rezept }, false)]
                                                }
                                                void onNextWeekDataChange(toSave, nextMonday)
                                                setNwEditMealKey(null); setNwMealSubMode(null); setNwManualDish('')
                                              },
                                            }),
                                            onMoveClick: () => { setNwMoveSource({ tag, slot, entry: e }); setNwRemoveConfirmKey(null); setNwGerichtEditKey(null) },
                                            onRemoveClick: () => setNwRemoveConfirmKey(nwRemoveConfirmKey === nwKey ? null : nwKey),
                                            removeConfirmNode: nwRemoveConfirmKey === nwKey ? (
                                              <div style={{ padding: '8px 4px 0', background: '#FEF2F2', borderRadius: 6, marginTop: 4 }}>
                                                <div style={{ fontSize: 12, color: '#B91C1C', fontWeight: 600, marginBottom: 6 }}>{e.emoji} {e.gericht} wirklich entfernen?</div>
                                                <div style={{ display: 'flex', gap: 6 }}>
                                                  <button onClick={() => void handleNwRemoveRequest(tag, slot, e)} style={{ flex: 2, padding: '7px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>
                                                    {isNwChef || canEditSettings ? '🗑 Ja, entfernen' : '📤 Entfernen vorschlagen'}
                                                  </button>
                                                  <button onClick={() => setNwRemoveConfirmKey(null)} style={{ flex: 1, padding: '7px', background: 'white', border: '1px solid #ddd', borderRadius: 7, fontSize: 11, cursor: 'pointer', color: '#555' }}>Abbrechen</button>
                                                </div>
                                              </div>
                                            ) : undefined,
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  )
                                })()}
                                {!isNwChef && !canEditSettings && !nwIsSwapMode && !nwMoveSource && nwConfirmed && (
                                  <div style={{ borderTop: '1px solid #f5f5f5', display: 'flex', gap: 4, padding: '4px 12px 6px' }}>
                                    <button onClick={() => { setNwMoveSource({ tag, slot, entry: e }); setNwRemoveConfirmKey(null) }}
                                      style={{ flex: 1, padding: '5px 4px', border: '1px solid #ddd', borderRadius: 7, background: 'white', cursor: 'pointer', fontSize: 11, color: '#555' }}>→ Verschieben</button>
                                    <button onClick={() => setNwRemoveConfirmKey(nwRemoveConfirmKey === nwKey ? null : nwKey)}
                                      style={{ flex: 1, padding: '5px 4px', border: `1px solid ${nwRemoveConfirmKey === nwKey ? '#DC2626' : '#ddd'}`, borderRadius: 7, background: nwRemoveConfirmKey === nwKey ? '#FEF2F2' : 'white', cursor: 'pointer', fontSize: 11, color: nwRemoveConfirmKey === nwKey ? '#DC2626' : '#555' }}>🗑 Entfernen</button>
                                  </div>
                                )}
                                {nwRemoveConfirmKey === nwKey && !isNwChef && !canEditSettings && !nwIsSwapMode && (
                                  <div style={{ padding: '8px 12px', background: '#FEF2F2', borderTop: '1px solid #FECACA' }}>
                                    <div style={{ fontSize: 12, color: '#B91C1C', fontWeight: 600, marginBottom: 6 }}>{e.emoji} {e.gericht} wirklich entfernen?</div>
                                    <div style={{ display: 'flex', gap: 6 }}>
                                      <button onClick={() => void handleNwRemoveRequest(tag, slot, e)} style={{ flex: 2, padding: '7px', background: '#DC2626', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>📤 Entfernen vorschlagen</button>
                                      <button onClick={() => setNwRemoveConfirmKey(null)} style={{ flex: 1, padding: '7px', background: 'white', border: '1px solid #ddd', borderRadius: 7, fontSize: 11, cursor: 'pointer', color: '#555' }}>Abbrechen</button>
                                    </div>
                                  </div>
                                )}
                                {!isNwChef && !canEditSettings && !nwIsSwapMode && !nwMoveSource && nwConfirmed && (() => {
                                  const isVorschlagOpen = nwGerichtVorschlagKey === nwKey
                                  return (
                                    <div style={{ borderTop: '1px solid #f5f5f5' }}>
                                      <button onClick={() => setNwGerichtVorschlagKey(isVorschlagOpen ? null : nwKey)}
                                        style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isVorschlagOpen ? '#1D9E75' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}>
                                        💬 Gericht vorschlagen
                                      </button>
                                      {isVorschlagOpen && (
                                        <div style={{ padding: '4px 12px 8px' }}>
                                          <input
                                            value={nwGerichtVorschlagText}
                                            onChange={ev => setNwGerichtVorschlagText(ev.target.value)}
                                            placeholder="Gerichtsname …"
                                            style={{ width: '100%', marginBottom: 6, border: '1px solid #e5e7eb', borderRadius: 6, padding: '4px 8px', fontSize: 11, outline: 'none', boxSizing: 'border-box' as const }}
                                          />
                                          <button
                                            onClick={() => void submitNwGerichtProposal(tag, slot, nwGerichtVorschlagText)}
                                            disabled={!nwGerichtVorschlagText.trim()}
                                            style={{ width: '100%', padding: '7px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer', opacity: !nwGerichtVorschlagText.trim() ? 0.4 : 1 }}>
                                            📤 Vorschlag senden
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  )
                                })()}
                                {nwMoveSource?.tag === tag && nwMoveSource.slot === slot && (
                                  <div style={{ borderTop: '1px solid #B2DFCC', background: '#F0FAF5', padding: '8px 12px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                                      <span style={{ fontSize: 11, fontWeight: 600, color: '#0F6E56' }}>→ Zielslot (nächste Woche)</span>
                                      <button onClick={() => { setNwMoveSource(null); setNwMovePendingTarget(null) }} style={{ fontSize: 11, color: '#B91C1C', background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px' }}>✕ Abbrechen</button>
                                    </div>
                                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                                      {WOCHENTAGE.flatMap(t =>
                                        (['Mittag', 'Abend'] as const).map(s => {
                                          if (s === 'Mittag' && !hasMittag(t)) return null
                                          if (t === tag && s === slot) return null
                                          const ex = (nextWeekData?.plan ?? []).find(p => p.tag === t && p.slot === s)
                                          const isPending = nwMovePendingTarget?.tag === t && nwMovePendingTarget.slot === s
                                          return (
                                            <button key={`${t}-${s}`}
                                              onClick={() => {
                                                if (!isPending) { setNwMovePendingTarget({ tag: t, slot: s }); return }
                                                if (canEditWeek(currentUser, 'nw')) {
                                                  void executeNwToNwMove(tag, slot, e, t, s)
                                                } else {
                                                  const nwFuerChef = getWochenchef('nw') || getOrgOrAdmin()
                                                  if (!nwFuerChef) { console.warn('[proposal] NW-Chef unbekannt'); setNwMoveSource(null); setNwMovePendingTarget(null); return }
                                                  void onProposalsChange([...proposals, { id: crypto.randomUUID(), type: 'verschieben' as const, tag, slot, vonChef: currentUser, fuerChef: nwFuerChef, dstTag: t, dstSlot: s, createdAt: new Date().toISOString(), weekStart: nwStart }]).then(() => { setNwMoveSource(null); setNwMovePendingTarget(null) })
                                                }
                                              }}
                                              style={{ padding: '5px 6px', border: `1px solid ${isPending ? '#1D9E75' : '#ddd'}`, borderRadius: 7, background: isPending ? '#E1F5EE' : 'white', cursor: 'pointer', textAlign: 'left', fontSize: 10 }}>
                                              <span style={{ color: '#888' }}>{TAG_SHORT[t]} {s === 'Mittag' ? '☀️' : '🌙'}</span>
                                              <br />
                                              <span style={{ fontWeight: ex ? 600 : 400, color: ex ? '#333' : '#bbb' }}>
                                                {ex ? `${ex.emoji} ${ex.gericht.slice(0, 14)}${ex.gericht.length > 14 ? '…' : ''}` : '— leer'}
                                              </span>
                                            </button>
                                          )
                                        })
                                      )}
                                    </div>
                                  </div>
                                )}
                                <div onClick={() => openNwSavedRecipe(e.gericht, e.emoji, e.tag, e.slot)} style={{ padding: '3px 12px 10px', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                                  <span style={{ fontSize: 18 }}>{e.emoji}</span>
                                  <div style={{ flex: 1 }}>
                                    <div style={{ fontSize: 13, fontWeight: 700, color: '#111', display: 'flex', alignItems: 'center', gap: 4 }}>
                                      {e.gericht}<span style={{ fontSize: 10, color: '#bbb' }}>›</span>
                                      {e.mahlzeitTyp === 'leicht' && <span style={{ fontSize: 9, background: '#EEF2FF', color: '#4338CA', borderRadius: 4, padding: '1px 5px', fontWeight: 600 }}>leicht</span>}
                                      {getRecipeAllergenWarningsForEntry(getMeal(nextWeekData?.mealsData ?? {}, e.tag, e.slot, e.gericht), e).length > 0 && (
                                        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, borderRadius: '50%', background: '#EF4444', color: 'white', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>!</span>
                                      )}
                                    </div>
                                    {(() => {
                                      const rezept = getMeal(nextWeekData?.mealsData ?? {}, e.tag, e.slot, e.gericht)
                                      const ersetzt = getErsetzteFromZutaten(rezept?.zutaten, normalizeEigenesEssen(e.eigenesEssen))
                                      const warnings = getRecipeAllergenWarningsForEntry(rezept, e)
                                      const eKey = `nwconfirmed-${e.tag}-${e.slot}`
                                      const isExp = expandedAllergenKeys.has(eKey)
                                      return (
                                        <>
                                          {warnings.length > 0 && (
                                            <div style={{ fontSize: 10, color: '#991B1B', marginTop: 1 }}>⚠️ ungelöst: {warnings.join(' · ')}</div>
                                          )}
                                          {ersetzt.length > 0 && (
                                            <div style={{ marginTop: 1 }}>
                                              <span role="button" onClick={ev => { ev.stopPropagation(); setExpandedAllergenKeys(prev => { const n = new Set(prev); if (n.has(eKey)) n.delete(eKey); else n.add(eKey); return n }) }} style={{ fontSize: 10, color: '#D97706', cursor: 'pointer' }}>
                                                🔸 angepasst für {extractPersonNames(ersetzt)} {isExp ? '▾' : '▸'}
                                              </span>
                                              {isExp && <div style={{ fontSize: 10, color: '#888', marginTop: 1 }}>{formatErsetzteZutatenKurz(ersetzt)}</div>}
                                            </div>
                                          )}
                                        </>
                                      )
                                    })()}
                                    {(() => {
                                      const prefix = `${e.tag} ${e.slot === 'Mittag' ? '☀️' : '🌙'}: `
                                      const ergs = (nextWeekData?.wishes ?? []).filter(w => w.text.startsWith(prefix))
                                      if (!ergs.length) return null
                                      const txt = ergs.map(w => w.text.slice(prefix.length)).join(', ')
                                      return <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>✏️ angepasst: {txt.length > 35 ? txt.slice(0, 35) + '…' : txt}</div>
                                    })()}
                                    {Object.entries(normalizeEigenesEssen(e.eigenesEssen)).map(([p, t]) => {
                                      const pm = activeMembers.find(m => m.id === p)
                                      return (
                                        <div key={p} style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 1 }}>
                                          <span style={{ flex: 1, fontSize: 10, color: '#92400E' }}>🙋 {pm?.name ?? p}{t ? `: ${t}` : ''}</span>
                                          {(isNwChef || canEditSettings) && (
                                            <button onClick={(ev) => { ev.stopPropagation(); clearNwEigen(e.tag, e.slot, p) }}
                                              style={{ flexShrink: 0, padding: '0px 5px', border: '1px solid #FECACA', borderRadius: 5, background: '#FEF2F2', color: '#DC2626', fontSize: 10, fontWeight: 700, cursor: 'pointer', lineHeight: '16px' }}>✕</button>
                                          )}
                                        </div>
                                      )
                                    })}
                                    <div style={{ fontSize: 11, color: '#aaa' }}>{e.minuten} min</div>
                                  </div>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )
                    })}

                    {/* Footer actions */}
                    <div style={{ padding: '8px 12px 10px', borderTop: nwConfirmed || nwPlan.length > 0 ? '1px solid #f0f0f0' : 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {/* Generate plan (when no plan yet) */}
                      {!nwPlanLoading && !nwPendingPlan && nwPlan.length === 0 && isNwChef && (
                        <button onClick={generateNwPlan}
                          style={{ padding: '9px 12px', border: 'none', borderRadius: 8, background: '#1D9E75', color: 'white', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                          🐀 Rémy fragen – Woche planen
                        </button>
                      )}
                      {/* Re-plan after confirmation */}
                      {!nwPlanLoading && !nwPendingPlan && nwConfirmed && isNwChef && (
                        <button onClick={() => { if (!window.confirm('Bestehenden Plan wirklich verwerfen?')) return; void generateNwPlan() }} disabled={nwPlanLoading}
                          style={{ padding: '8px 12px', border: '1px solid #ddd', borderRadius: 8, background: 'white', fontSize: 12, cursor: 'pointer', color: '#555' }}>
                          🔄 Neu planen
                        </button>
                      )}
                      {/* Context for non-chefs when no plan exists yet */}
                      {!nwPlanLoading && !nwPendingPlan && nwPlan.length === 0 && !isNwChef && (
                        <div style={{ padding: '8px 10px', background: '#F0FAF5', borderRadius: 8, border: '1px solid #B2DFCC' }}>
                          <div style={{ fontSize: 12, color: '#085041', fontWeight: 600 }}>
                            {nwChef
                              ? `📅 ${personNames[nwChef] ?? nwChef} plant die nächste Woche.`
                              : '📅 Wochenchef für nächste Woche noch nicht festgelegt.'}
                          </div>
                          {nwChef && (
                            <div style={{ fontSize: 11, color: '#0F6E56', marginTop: 2 }}>
                              Der Plan erscheint hier, sobald er freigegeben ist.
                            </div>
                          )}
                        </div>
                      )}

                      {/* Wish input (for non-nwChef or also nwChef) */}
                      {!nwPendingPlan && (
                        <div>
                          {nwConfirmed && (
                            <div style={{ fontSize: 11, color: '#6B7280', fontStyle: 'italic', marginBottom: 6 }}>
                              ℹ️ Der Plan für KW {nwKw} ist bestätigt. Dein Wunsch geht als Änderungsvorschlag {nwChef && personNames[nwChef] ? `an ${personNames[nwChef]} (Wochenchef)` : 'an den Wochenchef'}.
                            </div>
                          )}
                          {myNwWish ? (
                            <div style={{ fontSize: 11, color: '#0F6E56', display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span>✓ Dein Wunsch: „{myNwWish.text}"</span>
                              <button onClick={() => onNextWeekDataChange?.({ wishes: nwWishes.filter(x => x.id !== myNwWish.id) }, nextMonday)}
                                style={{ border: 'none', background: 'none', color: '#aaa', cursor: 'pointer', fontSize: 13, padding: 0 }}>×</button>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', gap: 6 }}>
                              <input value={nextWeekWishInput} onChange={ev => setNextWeekWishInput(ev.target.value)}
                                onKeyDown={ev => ev.key === 'Enter' && submitNextWeekWish()}
                                placeholder={`Essenswunsch für KW ${nwKw}…`}
                                style={{ flex: 1, border: '1px solid #e5e7eb', borderRadius: 7, padding: '5px 9px', fontSize: 12, outline: 'none', background: 'white' }} />
                              <button onClick={submitNextWeekWish} disabled={!nextWeekWishInput.trim() || nextWeekWishSaving}
                                style={{ padding: '5px 10px', borderRadius: 7, border: 'none', background: nextWeekWishInput.trim() ? '#1D9E75' : '#ddd', color: 'white', fontSize: 12, cursor: nextWeekWishInput.trim() ? 'pointer' : 'default' }}>
                                {nextWeekWishSaving ? '…' : '+ Wunsch'}
                              </button>
                            </div>
                          )}
                          {isNwChef && nwWishes.length > 0 && (
                            <div style={{ marginTop: 6, padding: '6px 8px', background: '#fff', borderRadius: 6, border: '1px solid #e5e7eb' }}>
                              <div style={{ fontSize: 10, color: '#888', marginBottom: 3 }}>Wünsche der Familie:</div>
                              {nwWishes.map(w => (
                                <div key={w.id} style={{ fontSize: 11, color: '#444', display: 'flex', alignItems: 'center', gap: 4, marginBottom: 2 }}>
                                  <span style={{ fontWeight: 700, color: CFG[w.person as Chef]?.c ?? '#333' }}>{personNames[w.person as Chef]}:</span>
                                  <span>„{w.text}"</span>
                                  <button onClick={() => onNextWeekDataChange?.({ wishes: nwWishes.filter(x => x.id !== w.id) }, nextMonday)}
                                    style={{ marginLeft: 'auto', border: 'none', background: 'none', color: '#ccc', cursor: 'pointer', fontSize: 13, lineHeight: 1 }}>×</button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )
          })()}
        </div>
      </div>
    )
  }

  // ── Home view ─────────────────────────────────────────────────────────────
  const todayMittag = getSlot(weekPlan, today, 'Mittag')
  const todayAbend = getSlot(weekPlan, today, 'Abend')

  function renderHomeSlot(tag: string, slot: WochenSlot, entry: WeekPlanEntry | null, isPast = false) {
    if (!entry) {
      if (isPast) return null
      return renderNewSlotPicker(tag, slot)
    }
    const key = `${tag}-${slot}`
    const isEditing = editMealKey === key
    const isAttendanceEdit = attendanceEditKey === key
    const canEdit = !planConfirmed || currentUser === wochenchef
    const canProposeChef = !shopDone
    const slotAnwesend = getSlotAnwesend(tag, slot)
    const isSwapSource = swapSource?.tag === tag && swapSource?.slot === slot
    const isSwapMode = !!swapSource
    return (
      <div key={slot} style={{ borderTop: '1px solid #f0f0f0', background: isSwapSource ? '#E1F5EE' : isSwapMode ? '#f9fff9' : 'transparent' }}>
        <div style={{ padding: '8px 12px 3px', display: 'flex', alignItems: 'center', gap: 6 }}>
          <SlotPill slot={slot} />
          <span
            onClick={canProposeChef && !isSwapMode ? () => toggleEditMeal(key) : undefined}
            style={{ fontSize: 11, color: '#555', cursor: canProposeChef && !isSwapMode ? 'pointer' : 'default', textDecoration: canProposeChef && !isSwapMode ? 'underline' : 'none', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
          >Koch: {personNames[entry.chef]}</span>
          <span style={{ fontSize: 10, color: '#ddd' }}>·</span>
          <span
            onClick={() => !isSwapMode && setAttendanceEditKey(isAttendanceEdit ? null : key)}
            style={{ fontSize: 11, color: '#555', cursor: isSwapMode ? 'default' : 'pointer', textDecoration: isSwapMode ? 'none' : 'underline', textDecorationStyle: 'dashed', textDecorationColor: '#bbb' }}
          >Essen: {slotEssenLabel(tag, slot)}</span>
          {!isSwapMode && hasPendingChefProposal(tag, slot) && (
            <span style={{ marginLeft: 'auto', fontSize: 10, color: '#92400E', background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 5, padding: '1px 6px' }}>⏳ Koch-Vorschlag</span>
          )}
          {!isSwapMode && !shopDone && hasPendingSwapProposal(tag, slot) && (
            <span style={{ marginLeft: 'auto', fontSize: 10, color: '#92400E', background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 5, padding: '1px 6px' }}>⏳ Tausch-Vorschlag</span>
          )}
          {planConfirmed && !shopDone && !isSwapMode && WOCHENTAGE.indexOf(tag) >= WOCHENTAGE.indexOf(today) && (
            <button
              onClick={() => handleSwapStart(tag, slot, entry)}
              style={{ marginLeft: 'auto', fontSize: 10, color: '#555', background: 'none', border: '1px solid #ddd', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', lineHeight: 1.4 }}
            >↔</button>
          )}
          {isSwapSource && (
            <button onClick={handleSwapCancel} style={{ marginLeft: 'auto', fontSize: 10, color: '#B91C1C', fontWeight: 700, background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px' }}>✕ Abbrechen</button>
          )}
          {isSwapMode && !isSwapSource && WOCHENTAGE.indexOf(tag) >= WOCHENTAGE.indexOf(today) && (
            <button
              onClick={() => handleSwapSelectTarget(tag, slot, entry)}
              style={{ marginLeft: 'auto', fontSize: 10, color: '#1D9E75', background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 6, padding: '2px 7px', cursor: 'pointer', fontWeight: 700 }}
            >↔ Hier tauschen</button>
          )}
        </div>
        {isEditing && canProposeChef && !isSwapMode && (
          <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
            {planConfirmed && currentUser !== wochenchef && (
              <div style={{ fontSize: 10, color: '#92400E', padding: '2px 0 6px' }}>⏳ Vorschlag an {personNames[wochenchef]}</div>
            )}
            <ChefPicker current={entry.chef} onSelect={chef => changeActiveChef(tag, slot, chef)} personNames={personNames} members={members} />
          </div>
        )}
        {planConfirmed && canEditWeek(currentUser, 'cw') && !shopDone && !isSwapMode && (() => {
          const gKey = key
          const isGerichtOpen = gerichtEditKey === gKey
          const stockItems = [...freezerItems, ...pantryItems]
          return (
            <div style={{ borderTop: '1px solid #f5f5f5' }}>
              <button
                onClick={() => { if (isGerichtOpen) { setGerichtEditKey(null); setMealSubMode(null); setManualDishTyp(null) } else { setGerichtEditKey(gKey); setEditMealKey(null); setMealSubMode(null); setManualDishTyp(null) } }}
                style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isGerichtOpen ? '#1D9E75' : '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
              >✏️ Gericht ändern</button>
              {isGerichtOpen && (
                <div style={{ padding: '4px 12px 8px', background: '#f9f9f9' }}>
                  {gerichtAendernPanel({
                    subMode: mealSubMode,
                    setSubMode: setMealSubMode,
                    textInput: manualDishInput,
                    setTextInput: setManualDishInput,
                    manualTyp: manualDishTyp,
                    setManualTyp: setManualDishTyp,
                    stockItems,
                    remyBusy: slotLoading === key,
                    anyBusy: (slotLoading !== null && slotLoading !== key) || dayLoading !== null,
                    currentTyp: entry.mahlzeitTyp as 'leicht' | 'normal' | undefined,
                    onRemy: () => replanSlot(tag, slot),
                    onTypToggle: () => replanSlot(tag, slot, entry.mahlzeitTyp === 'leicht' ? 'normal' : 'leicht'),
                    onApplyManual: (name, typ?) => applyActiveManualDish(tag, slot, name, typ),
                    bookConfirm: pendingBookConfirm,
                    rezeptbuchEntries,
                    eigenMembers: slotAnwesend.map(id => { const m = activeMembers.find(m => m.id === id); return { id, name: personNames[id] ?? id, allergien: m?.allergien ?? [] } }),
                    eigenNorm: normalizeEigenesEssen(entry.eigenesEssen),
                    eigenSelectedPerson: mealEigenPerson,
                    setEigenSelectedPerson: setMealEigenPerson,
                    onApplyEigen: (personId, text) => { void applyActiveEigen(tag, slot, personId, text) },
                    onClearEigen: (personId) => { void clearActiveEigen(tag, slot, personId) },
                    onApplyStock: (name, emoji) => applyActiveStockItem(tag, slot, name, emoji),
                    onApplyErgaenzung: (text) => {
                      void handleWishSubmit({ id: crypto.randomUUID(), person: currentUser!, tag, slot, type: 'ergaenzung', text, postConfirm: false })
                      setMealSubMode(null); setManualDishInput('')
                      setMealErgSaved(true); setTimeout(() => setMealErgSaved(false), 2500)
                    },
                    flash: mealErgSaved,
                    onOpenRezeptbuch: () => setRezeptbuchSelect({
                      tag, slot: slot as 'Mittag' | 'Abend',
                      applyFn: (sel) => {
                        const bookRezept = { ...sel.rezept, quelle: 'rezeptbuch' as string }
                        const newPlan = weekPlan.map(p => p.tag === tag && p.slot === slot ? { ...p, gericht: sel.gericht, emoji: sel.emoji, minuten: sel.minuten, quelle: 'rezeptbuch' } : p)
                        void onWeekPlanChange(newPlan, { ...mealsData, [sel.gericht]: bookRezept, [mealsKey(tag, slot as 'Mittag' | 'Abend')]: { ...bookRezept, fuerGericht: sel.gericht } })
                        closeMealPanel()
                      },
                    }),
                  })}
                  <button onClick={() => replanDay(tag)} disabled={dayLoading === tag || slotLoading !== null}
                    style={{ padding: '6px 12px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: 'pointer', fontSize: 11, color: '#888', textAlign: 'left', width: '100%', marginTop: 4 }}>
                    ↺ ganzer Tag neu planen
                  </button>
                </div>
              )}
            </div>
          )
        })()}
        {shopWarningKey === key && (() => {
          const closed = isShoppingClosed(new Date().toISOString().slice(0, 10))
          return closed ? (
            <div style={{ padding: '6px 12px 8px', background: '#FFF7ED', borderTop: '1px solid #FDBA74' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#C2410C' }}>🛒 Zutaten noch nicht eingekauft – heute {closed === 'sunday' ? 'ist Sonntag' : 'ist Feiertag'}, die Läden haben zu. Lieber etwas aus dem Vorrat?</div>
                <button onClick={() => setShopWarningKey(null)} style={{ background: 'none', border: 'none', color: '#999', fontSize: 16, cursor: 'pointer', padding: 0, lineHeight: 1, flexShrink: 0, marginLeft: 6 }}>✕</button>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button onClick={() => { setShopWarningKey(null); setGerichtEditKey(key); setMealSubMode('pantry') }}
                  style={{ flex: 1, padding: '6px 8px', border: '1px solid #FDBA74', borderRadius: 8, background: 'white', color: '#C2410C', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>❄️ Aus Vorrat</button>
                <button onClick={() => { setShopWarningKey(null); void replanSlot(tag, slot, undefined, 'Heute ist kein Einkauf möglich – bitte wähle ein Gericht, das hauptsächlich aus Gefriertruhe und Speisekammer zubereitet werden kann.') }}
                  style={{ flex: 1, padding: '6px 8px', border: '1px solid #FDBA74', borderRadius: 8, background: '#FFF7ED', color: '#C2410C', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}>⚡ Schnell & einfach</button>
              </div>
            </div>
          ) : (
            <div style={{ padding: '4px 12px 6px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#F9FAFB', borderTop: '1px solid #F0F0F0' }}>
              <span style={{ fontSize: 11, color: '#888' }}>🛒 Zutaten noch einkaufen</span>
              <button onClick={() => setShopWarningKey(null)} style={{ background: 'none', border: 'none', color: '#ccc', fontSize: 14, cursor: 'pointer', padding: 0, lineHeight: 1 }}>✕</button>
            </div>
          )
        })()}
        {isAttendanceEdit && !isSwapMode && (
          <div style={{ padding: '6px 12px 8px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, background: '#f9f9f9', borderTop: '1px solid #f0f0f0' }}>
            <span style={{ fontSize: 11, color: '#888', width: '100%' }}>Wer isst mit?</span>
            {allChefIds.map(c => {
              const on = slotAnwesend.includes(c)
              const cc = CFG[c] ?? Object.values(CFG)[0]
              return canEdit ? (
                <button key={c} onClick={() => toggleSlotAttendance(tag, slot, c)}
                  style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${on ? cc.c : '#ddd'}`, background: on ? cc.bg : 'white', color: on ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
                >{personNames[c] ?? c}</button>
              ) : (
                <span key={c} style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${on ? cc.c : '#e5e7eb'}`, background: on ? cc.bg : '#f3f4f6', color: on ? cc.c : '#ccc', fontSize: 11, fontWeight: 700 }}>{personNames[c] ?? c}</span>
              )
            })}
            {(() => {
              const dayAtt = attendance.find(a => a.tag === tag) as unknown as Record<string, unknown> | undefined
              const g = (dayAtt?.gaeste as number | undefined) ?? 0
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ fontSize: 11, color: '#888' }}>Gäste:</span>
                  <button onClick={() => changeGaeste(tag, -1)} disabled={g === 0} style={{ width: 22, height: 22, borderRadius: 6, border: '1px solid #ddd', background: 'white', fontSize: 14, cursor: g > 0 ? 'pointer' : 'default', opacity: g > 0 ? 1 : 0.4, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>−</button>
                  <span style={{ fontSize: 12, minWidth: 16, textAlign: 'center', fontWeight: 600 }}>{g}</span>
                  <button onClick={() => changeGaeste(tag, 1)} style={{ width: 22, height: 22, borderRadius: 6, border: '1px solid #ddd', background: 'white', fontSize: 14, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>+</button>
                </div>
              )
            })()}
            <button onClick={() => setAttendanceEditKey(null)} style={{ marginLeft: 'auto', padding: '4px 10px', border: '1px solid #ddd', borderRadius: 8, background: 'white', color: '#888', fontSize: 11, cursor: 'pointer' }}>Fertig</button>
          </div>
        )}
        <div
          onClick={() => openRecipe(entry.gericht, entry.emoji, entry.tag, entry.slot)}
          style={{ padding: '3px 12px 10px', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
        >
          <span style={{ fontSize: 18 }}>{entry.emoji}</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: '#111', display: 'flex', alignItems: 'center', gap: 4 }}>
              {entry.gericht}<span style={{ fontSize: 10, color: '#bbb' }}>›</span>
              {entry.mahlzeitTyp === 'leicht' && <span style={{ fontSize: 9, background: '#EEF2FF', color: '#4338CA', borderRadius: 4, padding: '1px 5px', fontWeight: 600 }}>leicht</span>}
              {getRecipeAllergenWarningsForEntry(getMeal(mealsData, entry.tag, entry.slot, entry.gericht), entry).length > 0 && (
                <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, borderRadius: '50%', background: '#EF4444', color: 'white', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>!</span>
              )}
              {(() => { const w = getErnährungsWarnung(entry, weekPlan); return w ? <span style={{ fontSize: 9, background: '#FEF3C7', color: '#D97706', borderRadius: 4, padding: '1px 5px', fontWeight: 600, flexShrink: 0 }}>{w}</span> : null })()}
            </div>
            {(() => {
              const rezept = getMeal(mealsData, entry.tag, entry.slot, entry.gericht)
              const ersetzt = getErsetzteFromZutaten(rezept?.zutaten, normalizeEigenesEssen(entry.eigenesEssen))
              const warnings = getRecipeAllergenWarningsForEntry(rezept, entry)
              const eKey = `other-${entry.tag}-${entry.slot}`
              const isExp = expandedAllergenKeys.has(eKey)
              return (
                <>
                  {warnings.length > 0 && (
                    <div style={{ fontSize: 10, color: '#991B1B', marginTop: 1 }}>⚠️ ungelöst: {warnings.join(' · ')}</div>
                  )}
                  {ersetzt.length > 0 && (
                    <div style={{ marginTop: 1 }}>
                      <span role="button" onClick={ev => { ev.stopPropagation(); setExpandedAllergenKeys(prev => { const n = new Set(prev); if (n.has(eKey)) n.delete(eKey); else n.add(eKey); return n }) }} style={{ fontSize: 10, color: '#D97706', cursor: 'pointer' }}>
                        🔸 angepasst für {extractPersonNames(ersetzt)} {isExp ? '▾' : '▸'}
                      </span>
                      {isExp && <div style={{ fontSize: 10, color: '#888', marginTop: 1 }}>{formatErsetzteZutatenKurz(ersetzt)}</div>}
                    </div>
                  )}
                </>
              )
            })()}
            {planSettings?.mahlzeitenBestaetigt && planSettings.mahlzeitenKonfig?.[tag] && (() => {
              const k = planSettings.mahlzeitenKonfig![tag]
              const erwartet = slot === 'Mittag' ? (k.mittag === 'kein' ? undefined : k.mittag) : k.abend
              if (erwartet && erwartet !== entry.mahlzeitTyp && entry.mahlzeitTyp !== undefined) {
                return <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>ℹ️ Mahlzeit-Typ geändert – Gericht über ✏️ anpassen.</div>
              }
              return null
            })()}
            {(() => {
              const ergs = wishes.filter((w): w is Extract<Wish, { type: 'ergaenzung' }> => w.type === 'ergaenzung' && w.tag === tag && w.slot === slot)
              if (!ergs.length) return null
              const txt = ergs.map(w => w.text).join(', ')
              return <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>✏️ angepasst: {txt.length > 35 ? txt.slice(0, 35) + '…' : txt}</div>
            })()}
            {entry.resteEsser && Object.entries(entry.resteEsser).map(([p, t]) => (
              <div key={p} style={{ fontSize: 10, color: '#92400E', marginTop: 1 }}>🍲 {personNames[p] ?? p}: {t}</div>
            ))}
            {Object.entries(normalizeEigenesEssen(entry.eigenesEssen)).map(([p, t]) => {
              const pm = activeMembers.find(m => m.id === p)
              const allergien = pm?.allergien ?? []
              const canRemove = canEditSettings || currentUser === wochenchef || p === currentUser
              return (
                <div key={p} style={{ fontSize: 10, color: '#555', marginTop: 1, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 4 }}>
                  <span>
                    🙋 {personNames[p] ?? p}{t ? `: ${t}` : ': eigenes Essen'}
                    {allergien.length > 0 && <span style={{ color: '#D97706' }}> · beachten: {allergien.join(', ')}</span>}
                  </span>
                  {canRemove && (
                    <button onClick={() => { void clearActiveEigen(entry.tag, entry.slot, p) }}
                      style={{ flexShrink: 0, padding: '0px 5px', border: '1px solid #FECACA', borderRadius: 5, background: '#FEF2F2', color: '#DC2626', fontSize: 10, fontWeight: 700, cursor: 'pointer' as const, lineHeight: '16px' }}
                    >✕</button>
                  )}
                </div>
              )
            })}
            {(Object.keys(normalizeEigenesEssen(entry.eigenesEssen)).length + Object.keys(entry.resteEsser ?? {}).length) > 0 && (() => {
              const excludedNames = [...Object.keys(normalizeEigenesEssen(entry.eigenesEssen)), ...Object.keys(entry.resteEsser ?? {})].map(p => personNames[p] ?? p)
              return shopDone
                ? <div style={{ fontSize: 10, color: '#92400E', marginTop: 1 }}>🛒 Es wird jetzt weniger gebraucht</div>
                : <div style={{ fontSize: 10, color: '#6366F1', marginTop: 1 }}>ℹ️ {excludedNames.join(', ')} {excludedNames.length === 1 ? 'isst' : 'essen'} heute selbst – Rezept manuell anpassen falls nötig</div>
            })()}
            <div style={{ fontSize: 11, color: '#aaa' }}>{entry.minuten} min</div>
          </div>
        </div>
        <WishesSection
          tag={tag} wishes={wishes} freezerItems={freezerItems} pantryItems={pantryItems}
          personNames={personNames} members={activeMembers} mittagsloseTage={mittagsloseTage} lockedSlot={slot}
          canAdd={!shopDone && !wishDeadlinePassed && !planConfirmed}
          deadlineHint={wishDeadlineHint} wishHint={currentUser === wochenchef || canEditSettings ? undefined : wishHint}
          isOpen={wishFormKey === `${tag}-${slot}`} initialPerson={currentUser} familyPrompt={familyPrompt}
          onOpen={() => openWishForm(tag, slot)} onClose={closeWishForm} onSubmitWish={handleWishSubmit} onRemove={removeWish}
        />
        {planConfirmed && !(currentUser === wochenchef || canEditSettings) && !shopDone && (() => {
          const pKey = `${tag}-${slot}`
          const myProposal = proposals.find(p => p.type === 'gericht' && p.tag === tag && p.slot === slot && p.vonChef === currentUser)
          if (myProposal?.ablehnungsGrund) {
            return (
              <div style={{ padding: '6px 12px 8px', borderTop: '1px solid #f0f0f0' }}>
                <div style={{ fontSize: 11, color: '#DC2626', marginBottom: 4 }}>✕ Vorschlag abgelehnt: „{myProposal.ablehnungsGrund}"</div>
                <button onClick={() => void onProposalsChange(proposals.filter(p => p.id !== myProposal.id))}
                  style={{ fontSize: 11, color: '#888', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>Verstanden</button>
              </div>
            )
          }
          if (myProposal) {
            return (
              <div style={{ padding: '5px 12px 6px', fontSize: 11, color: '#92400E', borderTop: '1px solid #f0f0f0' }}>
                ⏳ Vorschlag „{myProposal.newGericht}" wartet auf Bestätigung
              </div>
            )
          }
          const isOpen = gerichtVorschlagKey === pKey
          return (
            <div style={{ borderTop: '1px solid #f0f0f0' }}>
              <button
                onClick={() => { setGerichtVorschlagKey(isOpen ? null : pKey); setGerichtVorschlagText('') }}
                style={{ padding: '5px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: isOpen ? '#1D9E75' : '#bbb', cursor: 'pointer' }}
              >✏️ Gericht vorschlagen</button>
              {isOpen && (
                <div style={{ padding: '0 12px 8px', background: '#f9f9f9' }}>
                  <div style={{ fontSize: 10, color: '#92400E', padding: '2px 0 6px' }}>⏳ Vorschlag geht an {personNames[wochenchef]}</div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      value={gerichtVorschlagText}
                      onChange={ev => setGerichtVorschlagText(ev.target.value)}
                      onKeyDown={ev => ev.key === 'Enter' && void submitGerichtProposal(tag, slot, gerichtVorschlagText)}
                      placeholder="Neues Gericht …"
                      style={{ flex: 1, border: '1px solid #e5e7eb', borderRadius: 7, padding: '5px 9px', fontSize: 12, outline: 'none', background: 'white' }}
                    />
                    <button
                      onClick={() => void submitGerichtProposal(tag, slot, gerichtVorschlagText)}
                      disabled={!gerichtVorschlagText.trim() || saving}
                      style={{ padding: '5px 12px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer', opacity: !gerichtVorschlagText.trim() ? 0.5 : 1 }}
                    >Vorschlagen</button>
                  </div>
                </div>
              )}
            </div>
          )
        })()}
        {planConfirmed && (isPast || tag === today) && slotAnwesend.includes(currentUser) && onRateGericht && (
          <div style={{ borderTop: '1px solid #f5f5f5', padding: '5px 12px', display: 'flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 10, color: '#aaa', marginRight: 2 }}>⭐ Wie war's?</span>
            {[1,2,3,4,5].map(s => {
              const myRating = dishRatings.find(r => r.gerName.toLowerCase() === entry.gericht.toLowerCase() && r.member === currentUser)?.sterne ?? 0
              return (
                <button key={s}
                  onClick={() => onRateGericht(entry.gericht, s, currentUser, getMeal(mealsData, entry.tag, entry.slot, entry.gericht))}
                  style={{ fontSize: 18, background: 'none', border: 'none', cursor: 'pointer', padding: '0 1px', lineHeight: 1, color: s <= myRating ? '#F59E0B' : '#d1d5db' }}>★</button>
              )
            })}
          </div>
        )}
        {renderSchnellaktion(tag, slot, entry)}
      </div>
    )
  }

  if (weekPlan.length === 0) {
    const emptyWs = weekStart || getMondayIso()
    return (
      <div className="screen active">
        <div className="topbar"><h1>🍽 MenuFamPlan</h1></div>
        <div className="content">
          <div style={{ textAlign: 'center', fontSize: 12, color: '#888', marginBottom: 8 }}>
            KW {getKW(emptyWs)} · {getWeekRange(emptyWs)} · <span style={{ color: '#bbb' }}>noch nicht geplant</span>
          </div>
          {renderPlanSettingsButtons('home')}
          {error && (
            <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '10px 14px', marginBottom: 12, fontSize: 12, color: '#991B1B' }}>
              ⚠️ {error}
            </div>
          )}
          <div style={{ textAlign: 'center', padding: '20px 0 16px' }}>
            <div style={{ fontSize: 40, marginBottom: 8 }}>🐀</div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>Rémy plant eure Woche in Sekunden</div>
          </div>

          {/* Wochenchef-Info */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', background: '#F0FAF5', borderRadius: 12, marginBottom: 14, border: '1px solid #B2DFCC' }}>
            <span style={{ fontSize: 22 }}>👩‍🍳</span>
            <div>
              <div style={{ fontSize: 11, color: '#0F6E56', fontWeight: 600 }}>Wochenchef diese Woche</div>
              <div style={{ fontSize: 15, fontWeight: 700, color: '#111' }}>{personNames[wochenchef]}</div>
              {wochenchefHasNoAccount ? (
                <div style={{ fontSize: 11, color: '#92400E', marginTop: 2 }}>noch kein Konto – Organisator oder Eltern bestätigen stellvertretend</div>
              ) : (
                <div style={{ fontSize: 11, color: '#555', marginTop: 2 }}>Organisiert alles und kocht auch zwischendrin</div>
              )}
            </div>
          </div>

          {/* Wochenplan erstellen */}
          <div style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 12, overflow: 'hidden' }}>
            <div style={{ padding: '10px 14px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: '#111' }}>Wochenplan erstellen</span>
            </div>
            <div style={{ padding: '10px 14px' }}>
              {currentUser !== wochenchef && (
                <div style={{ fontSize: 11, color: '#888', marginBottom: 8 }}>
                  Wochenchef: <strong style={{ color: '#555' }}>{personNames[wochenchef]}</strong>
                </div>
              )}
              <button className="btn primary" onClick={
                todayWocheIdx > 0 && futureActiveDays.length > 0
                  ? () => setShowWeekHint(h => !h)
                  : () => startPlanning()
              }>
                🐀 Woche planen
              </button>
              {showWeekHint && todayWocheIdx > 0 && futureActiveDays.length > 0 && (
                <div style={{ marginTop: 10, padding: '10px 12px', background: '#fffbeb', border: '1px solid #fcd34d', borderRadius: 10, fontSize: 13, color: '#92400E' }}>
                  <div style={{ marginBottom: 8 }}>
                    Diese Woche läuft schon – Rémy plant nur noch {futureActiveDays.length === 1 ? futureActiveDays[0] : futureActiveDays.slice(0, -1).join(', ') + ' und ' + futureActiveDays[futureActiveDays.length - 1]}. Oder gleich die nächste Woche (KW{getKW(nextWeekStart || getNextMondayIso())}) planen?
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => { void startPlanning(futureActiveDays) }}>
                      📅 Restwoche planen
                    </button>
                    {canEditWeek(currentUser, 'nw') && (
                      <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => { setNwExpanded(true); void generateNwPlan() }}>
                        ➡️ Nächste Woche planen
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="screen active" style={{ position: 'relative' }}>
      {rezeptbuchSelect && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 150, background: 'white', display: 'flex', flexDirection: 'column' }}>
          <RezeptbuchScreen
            entries={rezeptbuchEntries}
            currentUser={currentUser}
            canEditSettings={canEditSettings}
            members={members}
            mealsData={mealsData}
            weekPlan={weekPlan}
            weekStart={weekStart ?? null}
            attendance={attendance}
            onBack={() => setRezeptbuchSelect(null)}
            onMarkGekocht={onMarkGekocht ?? (() => {})}
            selectionSlot={rezeptbuchSelect}
            onSelect={(sel) => { rezeptbuchSelect.applyFn(sel); setRezeptbuchSelect(null) }}
          />
        </div>
      )}
      {selectedMealName && (
        <RecipeModal name={selectedMealName} rezept={selectedRezept(selectedMealName)} loading={recipeLoading === selectedMealName} onClose={() => { setSelectedMealName(null); setRecipeContext(null); setAdjustAllergieHinweise([]); setAfterAdjustMealName(null); setRecipeSourceNote(null) }} canRewrite={currentUser === wochenchef || canEditSettings} onRewrite={rewriteRecipe} onAdjust={handleAdjustRecipe} allergieHinweise={adjustAllergieHinweise} offeneAllergene={getRecipeAllergenWarnings(selectedRezept(selectedMealName) ?? undefined)} onSaveToBook={onSaveToBook ? (r) => { void handleSaveToBook(r) } : undefined} savedToBook={savedToBookName === selectedMealName} saveToBookLoading={saveToBookLoading} showSaveAfterAdjust={afterAdjustMealName === selectedMealName && recipeLoading !== selectedMealName} alreadyInBook={rezeptbuchEntries.some(e => e.rezept.name.toLowerCase().trim() === selectedMealName.toLowerCase().trim())} onSaveAfterAdjust={() => { const _r = selectedRezept(selectedMealName); if (_r) void handleSaveToBook(_r); setAfterAdjustMealName(null) }} onDismissAfterAdjust={() => setAfterAdjustMealName(null)} recipeSourceNote={recipeSourceNote} />
      )}
      {restzutatenOverlay}
      {swapTarget && swapSource && (() => {
        const { tag: t1, slot: s1, entry: e1 } = swapSource
        const { tag: t2, slot: s2, entry: e2 } = swapTarget
        const mbs = members.length ? members : DEFAULT_MEMBERS
        const pc1 = getPersonCountForSlot(t1, s1, attendance, mbs)
        const pc2 = getPersonCountForSlot(t2, s2, attendance, mbs)
        const anw1 = getSlotAnwesend(t1, s1)
        const anw2 = getSlotAnwesend(t2, s2)
        const chef1MissingAtSlot2 = !anw2.includes(e1.chef)
        const chef2MissingAtSlot1 = !anw1.includes(e2.chef)
        const rezept1 = getMeal(mealsData, t1, s1, e1.gericht)
        const rezept2 = getMeal(mealsData, t2, s2, e2.gericht)
        const allergie1 = rezept1 ? checkAllergiesForSwap(rezept1, t1, s1, t2, s2, mbs, attendance) : []
        const allergie2 = rezept2 ? checkAllergiesForSwap(rezept2, t2, s2, t1, s1, mbs, attendance) : []
        const fresh1 = rezept1 ? checkFreshnessWarning(rezept1, t1, t2) : false
        const fresh2 = rezept2 ? checkFreshnessWarning(rezept2, t2, t1) : false
        const canSwapDirectly = currentUser === wochenchef || canEditSettings
        const hasWarnings = chef1MissingAtSlot2 || chef2MissingAtSlot1 || allergie1.length > 0 || allergie2.length > 0 || fresh1 || fresh2 || pc1 !== pc2
        return (
          <div style={{ position: 'fixed', inset: 0, zIndex: 200, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
            <div style={{ flex: 1, background: 'rgba(0,0,0,0.35)' }} onClick={() => { setSwapTarget(null) }} />
            <div style={{ background: 'white', borderRadius: '16px 16px 0 0', padding: '18px 16px 28px', maxHeight: '80vh', overflowY: 'auto' }}>
              <div style={{ fontSize: 14, fontWeight: 700, textAlign: 'center', marginBottom: 14 }}>↔ Tauschen bestätigen</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14, background: '#f9f9f9', padding: '10px 12px', borderRadius: 10 }}>
                <div style={{ flex: 1, textAlign: 'center' }}>
                  <div style={{ fontSize: 20 }}>{e1.emoji}</div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: '#111' }}>{e1.gericht}</div>
                  <div style={{ fontSize: 10, color: '#888' }}>{t1} {s1 === 'Mittag' ? '☀️' : '🌙'} ({pc1} P.)</div>
                </div>
                <div style={{ fontSize: 18, color: '#1D9E75', fontWeight: 700 }}>↔</div>
                <div style={{ flex: 1, textAlign: 'center' }}>
                  <div style={{ fontSize: 20 }}>{e2.emoji}</div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: '#111' }}>{e2.gericht}</div>
                  <div style={{ fontSize: 10, color: '#888' }}>{t2} {s2 === 'Mittag' ? '☀️' : '🌙'} ({pc2} P.)</div>
                </div>
              </div>

              {pc1 !== pc2 && (
                <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 8, padding: '8px 10px', marginBottom: 8, fontSize: 11, color: '#1E40AF' }}>
                  👥 Personenzahlen unterscheiden sich ({pc1} ↔ {pc2}) – Mengen werden automatisch umgerechnet
                </div>
              )}

              {(allergie1.length > 0 || allergie2.length > 0) && (
                <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#92400E', marginBottom: 4 }}>⚠️ Allergie-Hinweis</div>
                  {allergie1.map((w, i) => (
                    <div key={`a1-${i}`} style={{ fontSize: 11, color: '#92400E', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}>
                      <span>{w} bei {e1.gericht} → {t2}</span>
                      <button onClick={() => { handleSwapCancel(); setSelectedMealName(e1.gericht) }} style={{ fontSize: 10, color: '#92400E', background: 'none', border: '1px solid #FCD34D', borderRadius: 4, padding: '1px 5px', cursor: 'pointer', marginLeft: 6, whiteSpace: 'nowrap' }}>Rezept anpassen</button>
                    </div>
                  ))}
                  {allergie2.map((w, i) => (
                    <div key={`a2-${i}`} style={{ fontSize: 11, color: '#92400E', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}>
                      <span>{w} bei {e2.gericht} → {t1}</span>
                      <button onClick={() => { handleSwapCancel(); setSelectedMealName(e2.gericht) }} style={{ fontSize: 10, color: '#92400E', background: 'none', border: '1px solid #FCD34D', borderRadius: 4, padding: '1px 5px', cursor: 'pointer', marginLeft: 6, whiteSpace: 'nowrap' }}>Rezept anpassen</button>
                    </div>
                  ))}
                </div>
              )}

              {(fresh1 || fresh2) && (
                <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#92400E', marginBottom: 4 }}>❄️ Frische-Hinweis</div>
                  {fresh1 && <div style={{ fontSize: 11, color: '#92400E' }}>{e1.gericht} enthält empfindliche Zutaten – auf {t2} verschoben</div>}
                  {fresh2 && <div style={{ fontSize: 11, color: '#92400E' }}>{e2.gericht} enthält empfindliche Zutaten – auf {t1} verschoben</div>}
                </div>
              )}

              {(chef1MissingAtSlot2 || chef2MissingAtSlot1) && (
                <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#991B1B', marginBottom: 6 }}>👨‍🍳 Koch nicht anwesend</div>
                  {chef1MissingAtSlot2 && (
                    <div style={{ marginBottom: 8 }}>
                      <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 4 }}>{personNames[e1.chef]} ist {t2} {s2 === 'Mittag' ? 'mittags' : 'abends'} nicht da – wer kocht {e1.gericht}?</div>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {mbs.filter(m => anw2.includes(m.id as Chef)).map(m => {
                          const cc = CFG[m.id] ?? Object.values(CFG)[0]
                          const active = (swapChef2 ?? e1.chef) === m.id
                          return (
                            <button key={m.id} onClick={() => setSwapChef2(m.id as Chef)}
                              style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${active ? cc.c : '#ddd'}`, background: active ? cc.bg : 'white', color: active ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>
                              {personNames[m.id] ?? m.id}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  {chef2MissingAtSlot1 && (
                    <div>
                      <div style={{ fontSize: 11, color: '#991B1B', marginBottom: 4 }}>{personNames[e2.chef]} ist {t1} {s1 === 'Mittag' ? 'mittags' : 'abends'} nicht da – wer kocht {e2.gericht}?</div>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {mbs.filter(m => anw1.includes(m.id as Chef)).map(m => {
                          const cc = CFG[m.id] ?? Object.values(CFG)[0]
                          const active = (swapChef1 ?? e2.chef) === m.id
                          return (
                            <button key={m.id} onClick={() => setSwapChef1(m.id as Chef)}
                              style={{ padding: '4px 10px', borderRadius: 8, border: `1px solid ${active ? cc.c : '#ddd'}`, background: active ? cc.bg : 'white', color: active ? cc.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>
                              {personNames[m.id] ?? m.id}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!canSwapDirectly && (
                <div style={{ fontSize: 11, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                  ⏳ Dein Tausch-Vorschlag geht als Antrag an {personNames[wochenchef]}.
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <button
                  onClick={() => void handleSwapConfirm()}
                  disabled={swapSaving}
                  style={{ flex: 1, padding: '11px 0', background: swapSaving ? '#aaa' : (hasWarnings ? '#F59E0B' : '#1D9E75'), color: 'white', border: 'none', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: swapSaving ? 'default' : 'pointer' }}
                >
                  {swapSaving ? '⏳ Tausche…' : canSwapDirectly ? '↔ Jetzt tauschen' : '↔ Vorschlag senden'}
                </button>
                <button onClick={() => setSwapTarget(null)} style={{ padding: '11px 14px', background: 'white', border: '1px solid #ddd', borderRadius: 10, fontSize: 13, color: '#555', cursor: 'pointer' }}>Abbrechen</button>
              </div>
            </div>
          </div>
        )
      })()}
      <div className="topbar"><h1>🍽 MenuFamPlan</h1></div>
      <div className="content">
        {error && (
          <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '10px 14px', marginBottom: 12, fontSize: 12, color: '#991B1B' }}>
            ⚠️ {error}
          </div>
        )}
        {swapSource && !swapTarget && (
          <div style={{ background: '#E1F5EE', border: '1px solid #B2DFCC', borderRadius: 10, padding: '10px 14px', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 18 }}>{swapSource.entry.emoji}</span>
            <div style={{ flex: 1, fontSize: 12, color: '#085041' }}>
              <span style={{ fontWeight: 700 }}>Tausch-Modus:</span> Antippe eine andere Mahlzeit als Zielplatz
            </div>
            <button onClick={handleSwapCancel} style={{ fontSize: 11, color: '#555', background: 'white', border: '1px solid #ddd', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' }}>✕ Abbrechen</button>
          </div>
        )}
        {renderWochenchefDecisions()}
        {canEditSettings && !planConfirmed && weekPlan.length > 0 && currentUser !== wochenchef && (
          <div style={{ marginBottom: 14, border: '1px solid #FCD34D', borderRadius: 12, overflow: 'hidden' }}>
            <div style={{ background: '#FFFBEB', padding: '10px 14px 8px', borderBottom: '1px solid #FDE68A' }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: '#92400E' }}>📋 Plan festmachen</span>
            </div>
            <div style={{ padding: '12px 14px', background: '#FFFBEB' }}>
              <div style={{ fontSize: 12, color: '#555', marginBottom: 8 }}>
                {wochenchefHasNoAccount
                  ? <><strong>{personNames[wochenchef]}</strong> hat kein Konto – du kannst den Plan stellvertretend festmachen.</>
                  : <>Du kannst den Plan für <strong>{personNames[wochenchef]}</strong> festmachen.</>}
              </div>
              <button className="btn primary" onClick={festmachenPlan} disabled={saving} style={{ background: '#1D9E75', fontSize: 13 }}>
                {saving ? '⏳ Speichern…' : '✅ Plan festmachen'}
              </button>
            </div>
          </div>
        )}
        {nwAlertDeadline && (
          <div style={{
            background: nwAlertDeadline.passed ? '#FEF2F2' : '#FFFBEB',
            border: `1px solid ${nwAlertDeadline.passed ? '#FECACA' : '#FCD34D'}`,
            borderRadius: 10, padding: '10px 14px', marginBottom: 14,
            display: 'flex', alignItems: 'flex-start', gap: 10,
          }}>
            <span style={{ fontSize: 16, flexShrink: 0 }}>{nwAlertDeadline.passed ? '🔴' : '⚠️'}</span>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: nwAlertDeadline.passed ? '#991B1B' : '#92400E', marginBottom: 2 }}>
                Nächste Woche noch nicht freigegeben{nwAlertDeadline.passed ? ' – Einkaufsfrist abgelaufen!' : ''}
              </div>
              <div style={{ fontSize: 11, color: nwAlertDeadline.passed ? '#B91C1C' : '#78350F' }}>
                {nwAlertDeadline.passed
                  ? `Einkauf war am ${nwAlertDeadline.shoppingDayName} – bitte jetzt trotzdem planen.`
                  : `Bitte bis ${nwAlertDeadline.deadlineDayName} 20:00 Uhr planen – Einkauf ist am ${nwAlertDeadline.shoppingDayName}.`}
              </div>
            </div>
          </div>
        )}
        {!planConfirmed && weekPlan.length > 0 && currentUser !== wochenchef && (
          <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 10, padding: '10px 14px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 16, flexShrink: 0 }}>⏳</span>
            <div style={{ fontSize: 12, color: '#92400E' }}>
              Plan gespeichert – <strong>{personNames[wochenchef]}</strong> muss noch bestätigen.
              {wochenchefHasNoAccount && <span style={{ display: 'block', marginTop: 2 }}>(noch kein Konto – Organisator oder Eltern bestätigen stellvertretend)</span>}
            </div>
          </div>
        )}
        {vorratHinweis && currentUser === wochenchef && (
          <div style={{ background: '#FFFBEB', border: '1px solid #FCD34D', borderRadius: 10, padding: '10px 14px', marginBottom: 14, display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <span style={{ fontSize: 16, flexShrink: 0 }}>📦</span>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: '#92400E', marginBottom: 2 }}>Speisekammer-Vorräte prüfen</div>
              <div style={{ fontSize: 11, color: '#555' }}>Rémy hat Speisekammer-Artikel eingeplant. Bitte im Vorräte-Tab die verbrauchten Artikel entfernen.</div>
            </div>
            <button onClick={() => setVorratHinweis(false)} style={{ border: 'none', background: 'none', color: '#bbb', fontSize: 18, cursor: 'pointer', lineHeight: 1, flexShrink: 0 }}>×</button>
          </div>
        )}
        {planConfirmed && (
          <div style={{ background: '#F0FAF5', border: '1px solid #B2DFCC', borderRadius: 10, padding: '10px 14px', marginBottom: 12 }}>
            {currentUser !== wochenchef ? (
              <>
                <div style={{ fontSize: 13, fontWeight: 600, color: '#0F6E56', marginBottom: 3 }}>
                  Hallo {personNames[currentUser]}! 👋
                </div>
                <div style={{ fontSize: 12, color: '#444', marginBottom: shoppingDays.length > 0 ? 4 : 0 }}>
                  Diese Woche ist <strong>{personNames[wochenchef]}</strong>{wochenchefHasNoAccount && <span style={{ color: '#92400E' }}> (noch kein Konto)</span>} der Wochenchef (organisiert und kocht mit). Die Woche ist bereits geplant – du kannst aber noch Änderungswünsche an den Wochenchef schicken.
                </div>
                {shoppingDays.length > 0 && (
                  <div style={{ fontSize: 12, color: '#444' }}>
                    Einkauf am <strong>{shoppingDays.map(d => shoppingPersons[d] ? `${d} (${personNames[shoppingPersons[d]]})` : d).join(' und ')}</strong>.
                  </div>
                )}
              </>
            ) : (
              <>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#0F6E56', marginBottom: 3 }}>
                  ✅ Woche bestätigt · KW {getKW(weekStart || getMondayIso())}
                </div>
                <div style={{ fontSize: 12, color: '#444', marginBottom: shoppingDays.length > 0 ? 4 : 0 }}>
                  Du bist diese Woche Wochenchef – du organisierst die Woche und kochst mit.
                </div>
                {shoppingDays.length > 0 && (
                  <div style={{ fontSize: 12, color: '#444' }}>
                    Einkauf am <strong>{shoppingDays.map(d => shoppingPersons[d] ? `${d} (${personNames[shoppingPersons[d]]})` : d).join(' und ')}</strong>.
                  </div>
                )}
              </>
            )}
          </div>
        )}
        {planConfirmed && nextWeekData?.wochenchef === currentUser && (() => {
          const nextMonday = nextWeekStart || getNextMondayIso()
          const nwKw = getKW(nextMonday)
          return (
            <div style={{ background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 10, padding: '10px 14px', marginBottom: 12, display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <span style={{ fontSize: 16, flexShrink: 0 }}>🗓️</span>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#1E40AF', marginBottom: 2 }}>
                  Laut Fairplay bist du nächste Woche (KW {nwKw}) dran 😊
                </div>
                <div style={{ fontSize: 11, color: '#1E40AF' }}>
                  {canEditSettings
                    ? <>Passt es dir nicht?{' '}<button onClick={onGoToMehr} style={{ border: 'none', background: 'none', color: '#1D9E75', fontSize: 11, cursor: 'pointer', padding: 0, textDecoration: 'underline' }}>Mehr → Wochenchefs</button>{' '}zum Tauschen.</>
                    : 'Passt es dir nicht? Sag Organisator oder Eltern Bescheid.'
                  }
                </div>
              </div>
            </div>
          )
        })()}
        {(() => {
          const ws = weekStart ?? getMondayIso()
          return (
            <div style={{ textAlign: 'center', fontSize: 12, color: '#888', marginBottom: 8 }}>
              KW {getKW(ws)} · {getWeekRange(ws)}
            </div>
          )
        })()}
        {renderPlanSettingsButtons('home')}
        {pastPlannedDays.length > 0 && (
          <button
            onClick={() => setShowPastDays(v => !v)}
            style={{ background: 'none', border: 'none', color: '#aaa', fontSize: 11, cursor: 'pointer', padding: '0 0 10px', display: 'block' }}
          >
            {showPastDays ? '↑ Vergangene Tage ausblenden' : `↓ Vergangene Tage anzeigen (${pastPlannedDays.length})`}
          </button>
        )}
        {showPastDays && pastPlannedDays.map(tag => {
          const pastMittag = getSlot(weekPlan, tag, 'Mittag')
          const pastAbend = getSlot(weekPlan, tag, 'Abend')
          return (
            <div key={tag} style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 14, overflow: 'hidden' }}>
              <div style={{ padding: '8px 12px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#aaa' }}>{tag}<span style={{ fontWeight: 400, color: '#bbb' }}>, {getTagDate(weekMonday, tag)}</span></span>
              </div>
              {hasMittag(tag) && renderHomeSlot(tag, 'Mittag', pastMittag, true)}
              {renderHomeSlot(tag, 'Abend', pastAbend, true)}
            </div>
          )
        })}
        <div style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 14, overflow: 'hidden' }}>
          <div style={{ padding: '8px 12px', background: '#f0faf5', borderBottom: '1px solid #e0f0e8', display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ flex: 1, fontSize: 12, fontWeight: 700, color: '#085041' }}>Heute · {today}</span>
            <span className="pill today">Heute</span>
          </div>
          {hasMittag(today) && renderHomeSlot(today, 'Mittag', todayMittag)}
          {renderHomeSlot(today, 'Abend', todayAbend)}
        </div>

        {nextDays.map(tag => {
          const nextMittag = getSlot(weekPlan, tag, 'Mittag')
          const nextAbend = getSlot(weekPlan, tag, 'Abend')
          return (
            <div key={tag} style={{ borderRadius: 12, border: '1px solid #e5e7eb', marginBottom: 14, overflow: 'hidden' }}>
              <div style={{ padding: '8px 12px', background: '#f9fafb', borderBottom: '1px solid #f0f0f0' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#444' }}>{tag}<span style={{ fontWeight: 400, color: '#aaa' }}>, {getTagDate(weekMonday, tag)}</span></span>
              </div>
              {hasMittag(tag) && renderHomeSlot(tag, 'Mittag', nextMittag)}
              {renderHomeSlot(tag, 'Abend', nextAbend)}
            </div>
          )
        })}

        <div style={{ textAlign: 'center', marginTop: 20 }}>
          <button
            onClick={() => setView('week')}
            style={{ border: 'none', background: 'none', color: '#1D9E75', fontSize: 13, fontWeight: 500, cursor: 'pointer' }}
          >
            📋 Ganze Woche ansehen →
          </button>
        </div>
      </div>
      {canEditWeek(currentUser, 'cw') && !planConfirmed && (
        <div style={{ padding: '0 20px 16px' }}>
          <button className="btn soft" onClick={() => startPlanning()}>🔄 Neu planen</button>
        </div>
      )}
    </div>
  )
}

function SlotPill({ slot }: { slot: WochenSlot }) {
  return (
    <span style={{
      fontSize: 10, fontWeight: 700, padding: '2px 7px', borderRadius: 5, whiteSpace: 'nowrap',
      background: slot === 'Mittag' ? '#FEF3C7' : '#FFF1EE',
      color: slot === 'Mittag' ? '#92400E' : '#C2410C',
    }}>
      {slot}
    </span>
  )
}

function ChefPicker({ current, onSelect, personNames, members }: { current: Chef; onSelect: (c: Chef) => void; personNames: Record<string, string>; members: import('../lib/state').FamilyMember[] }) {
  const cfg = buildMemberCfg(members)
  return (
    <div style={{ padding: '4px 12px 8px', display: 'flex', gap: 4 }}>
      {members.map((m) => {
        const c = cfg[m.id] ?? Object.values(cfg)[0]
        const active = current === m.id
        return (
          <button
            key={m.id}
            onClick={() => onSelect(m.id)}
            style={{ padding: '4px 10px 5px', borderRadius: 8, border: '1px solid', borderColor: active ? c.c : '#ddd', background: active ? c.bg : 'white', color: active ? c.c : '#aaa', fontSize: 11, fontWeight: 700, cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1 }}
          >
            <span>{personNames[m.id] ?? m.id}</span>
            {m.chefStat && <span style={{ fontSize: 9, fontWeight: 400, opacity: 0.7 }}>{m.chefStat.count}×</span>}
          </button>
        )
      })}
    </div>
  )
}

type WishMode = 'ergaenzung' | 'alternative' | 'vorrat' | 'remy'

interface WishesSectionProps {
  tag: string
  wishes: Wish[]
  freezerItems: FreezerItem[]
  pantryItems: PantryItem[]
  personNames: Record<Chef, string>
  members?: FamilyMember[]
  mittagsloseTage: string[]
  lockedSlot?: WochenSlot
  showExisting?: boolean
  canAdd?: boolean
  deadlineHint?: string
  wishHint?: string
  isOpen: boolean
  initialPerson: Chef
  familyPrompt: string
  fullWidth?: boolean
  onOpen: () => void
  onClose: () => void
  onSubmitWish: (wish: Wish) => void
  onRemove: (id: string) => void
}

function WishesSection({
  tag, wishes, freezerItems, pantryItems, personNames, members, mittagsloseTage,
  lockedSlot, showExisting = true, canAdd = true, deadlineHint, wishHint, isOpen, initialPerson, familyPrompt,
  fullWidth,
  onOpen, onClose, onSubmitWish, onRemove,
}: WishesSectionProps) {
  const CFG = buildMemberCfg(members ?? DEFAULT_MEMBERS)
  const dayWishes = wishes.filter(w => w.tag === tag && (!lockedSlot || w.slot === lockedSlot))

  const [wishPerson, setWishPerson] = useState<Chef>(initialPerson)
  const [wishSlot, setWishSlot] = useState<WochenSlot>(lockedSlot ?? 'Abend')
  const [wishMode, setWishMode] = useState<WishMode>('ergaenzung')
  const [wishText, setWishText] = useState('')
  const [wishDish, setWishDish] = useState<{ name: string; emoji: string } | null>(null)
  const [remySuggestions, setRemySuggestions] = useState<RemyVorschlag[]>([])
  const [remyLoading, setRemyLoading] = useState(false)
  const [vorratIngredient, setVorratIngredient] = useState<{ name: string; emoji: string } | null>(null)

  function handleOpen() {
    setWishPerson(initialPerson)
    setWishSlot(lockedSlot ?? 'Abend')
    setWishMode('ergaenzung')
    setWishText('')
    setWishDish(null)
    setRemySuggestions([])
    setVorratIngredient(null)
    onOpen()
  }

  function switchMode(mode: WishMode) {
    setWishMode(mode)
    setWishText('')
    setWishDish(null)
    setRemySuggestions([])
    setVorratIngredient(null)
    if (mode === 'remy') fetchRemy(mode)
  }

  async function fetchRemy(mode: WishMode) {
    if (mode !== 'remy') return
    setRemyLoading(true)
    try {
      const results = await getRemySuggestions({
        wishes: wishes.filter(w => w.tag === tag && w.slot === wishSlot),
        zustimmungen: [],
        choDay: tag,
        choSlot: wishSlot,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        familyPrompt,
      })
      setRemySuggestions(results)
    } catch {
      setRemySuggestions([])
    }
    setRemyLoading(false)
  }

  async function fetchRemyForVorrat(ingredient: { name: string; emoji: string }) {
    setRemyLoading(true)
    setRemySuggestions([])
    try {
      const results = await getRemySuggestions({
        wishes: [
          ...wishes.filter(w => w.tag === tag && w.slot === wishSlot),
          { id: 'vorrat-hint', person: wishPerson, tag, slot: wishSlot, type: 'ergaenzung', text: `Gericht mit ${ingredient.name} aus dem Vorrat` },
        ],
        zustimmungen: [],
        choDay: tag,
        choSlot: wishSlot,
        freezerList: getFreezerListString(freezerItems),
        pantryList: getPantryListString(pantryItems),
        familyPrompt,
      })
      setRemySuggestions(results)
    } catch {
      setRemySuggestions([])
    }
    setRemyLoading(false)
  }

  function handleSlotChange(s: WochenSlot) {
    setWishSlot(s)
    if (wishMode === 'remy') {
      setRemySuggestions([])
      fetchRemy('remy')
    }
  }

  function handleSubmit() {
    const base = { id: crypto.randomUUID(), person: wishPerson, tag, slot: wishSlot }
    let wish: Wish
    if (wishMode === 'ergaenzung') {
      if (!wishText.trim()) return
      wish = { ...base, type: 'ergaenzung', text: wishText.trim() }
    } else {
      if (!wishDish && !wishText.trim()) return
      wish = wishDish
        ? { ...base, type: 'alternative', dishName: wishDish.name, emoji: wishDish.emoji }
        : { ...base, type: 'alternative', dishName: wishText.trim(), emoji: '🍽️' }
    }
    onSubmitWish(wish)
    setWishText('')
    setWishDish(null)
    setWishMode('ergaenzung')
    setRemySuggestions([])
    setVorratIngredient(null)
  }

  const stockItems = [...freezerItems, ...pantryItems]
  const canSubmit = wishMode === 'ergaenzung'
    ? wishText.trim().length > 0
    : wishDish !== null || wishText.trim().length > 0

  return (
    <div style={fullWidth ? { borderTop: '1px solid #f5f5f5' } : { padding: '6px 12px 8px', borderTop: '1px solid #f0f0f0' }}>
      {showExisting && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', ...(fullWidth ? { padding: '6px 12px 0' } : {}) }}>
          {dayWishes.map(w => {
            const c = CFG[w.person] ?? Object.values(CFG)[0]
            const slotIcon = w.slot === 'Mittag' ? '🌞' : '🌙'
            const typeLabel = w.type === 'alternative' ? '🔄 ' : ''
            const content = w.type === 'ergaenzung' ? w.text : `${w.emoji} ${w.dishName}`
            return (
              <span key={w.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, background: c.bg, color: c.c, borderRadius: 8, padding: '2px 6px', fontSize: 11 }}>
                <span style={{ fontWeight: 700 }}>{personNames[w.person]}</span>
                <span style={{ opacity: 0.6 }}>{slotIcon}</span>
                <span>{typeLabel}{content}</span>
                <button onClick={() => onRemove(w.id)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', fontSize: 12, padding: '0 0 0 2px', lineHeight: 1 }}>×</button>
              </span>
            )
          })}
        </div>
      )}
      {!isOpen && canAdd && (
        fullWidth ? (
          <button
            onClick={handleOpen}
            style={{ width: '100%', padding: '6px 12px', background: 'none', border: 'none', textAlign: 'left', fontSize: 11, color: '#bbb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
          >✏️ Gericht ändern</button>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
            <button
              onClick={handleOpen}
              style={{ fontSize: 11, color: '#bbb', border: '1px dashed #ddd', borderRadius: 8, padding: '2px 8px', background: 'none', cursor: 'pointer' }}
            >+ Änderungswunsch</button>
          </div>
        )
      )}
      {!isOpen && !canAdd && deadlineHint && (
        <div style={fullWidth ? { padding: '4px 12px' } : { display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
          <span style={{ fontSize: 10, color: '#9ca3af', fontStyle: 'italic' }}>{deadlineHint}</span>
        </div>
      )}

      {isOpen && (
        <div style={fullWidth
          ? { padding: '4px 12px 8px', background: '#f9f9f9', display: 'flex', flexDirection: 'column', gap: 8 }
          : { marginTop: 8, padding: 10, background: '#f9f9f9', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {wishHint && (
            <div style={{ fontSize: 11, color: '#6B7280', fontStyle: 'italic' }}>ℹ️ {wishHint}</div>
          )}
          {/* Slot */}
          {!mittagsloseTage.includes(tag) && !lockedSlot && (
            <div style={{ display: 'flex', gap: 4 }}>
              {(['Mittag', 'Abend'] as const).map(s => (
                <button key={s} onClick={() => handleSlotChange(s)}
                  style={{ fontSize: 11, padding: '2px 10px', border: '1px solid', borderColor: wishSlot === s ? '#1D9E75' : '#ddd', borderRadius: 6, background: wishSlot === s ? '#E1F5EE' : 'white', color: wishSlot === s ? '#0F6E56' : '#aaa', cursor: 'pointer' }}
                >
                  {s === 'Mittag' ? '🌞 Mittag' : '🌙 Abend'}
                </button>
              ))}
            </div>
          )}

          {/* Modus */}
          <div style={{ display: 'flex', gap: 4, flexWrap: fullWidth ? undefined : 'wrap' }}>
            {([
              { mode: 'ergaenzung', label: '➕ Zutat hinzufügen' },
              { mode: 'alternative', label: '🔄 Anderes Gericht' },
              { mode: 'vorrat', label: '❄️ Aus Vorrat' },
              { mode: 'remy', label: '🐀 Rémy fragen' },
            ] as { mode: WishMode; label: string }[]).map(({ mode, label }) => (
              <button key={mode} onClick={() => switchMode(mode)}
                style={fullWidth
                  ? { flex: 1, padding: '6px 4px', border: `1px solid ${wishMode === mode ? '#1D9E75' : '#ddd'}`, borderRadius: 8, background: wishMode === mode ? '#E1F5EE' : 'white', cursor: 'pointer', fontSize: 11, color: wishMode === mode ? '#0F6E56' : '#555' }
                  : { fontSize: 11, padding: '2px 10px', border: '1px solid', borderColor: wishMode === mode ? '#1D9E75' : '#ddd', borderRadius: 6, background: wishMode === mode ? '#E1F5EE' : 'white', color: wishMode === mode ? '#0F6E56' : '#aaa', cursor: 'pointer' }}
              >
                {label}
              </button>
            ))}
          </div>
          <div style={{ fontSize: 10, color: '#888', marginTop: -2 }}>
            {wishMode === 'ergaenzung' && 'Zutat ergänzen oder weglassen – z.B. „kein Käse", „Erbsen dazu"'}
            {wishMode === 'alternative' && 'Ein komplett anderes Gericht vorschlagen – ersetzt das geplante Gericht'}
            {wishMode === 'vorrat' && 'Ein Gericht aus Gefriertruhe oder Speisekammer wählen'}
            {wishMode === 'remy' && 'Rémy macht Vorschläge passend zu euren Vorlieben'}
          </div>

          {/* Ergänzung */}
          {wishMode === 'ergaenzung' && (
            <input
              type="text" value={wishText}
              onChange={e => setWishText(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && canSubmit && handleSubmit()}
              placeholder="z.B. Erbsen dazu, kein Käse bitte…"
              autoFocus
              style={{ fontSize: 12, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 6, outline: 'none' }}
            />
          )}

          {/* Eigenes Gericht */}
          {wishMode === 'alternative' && (
            <input
              type="text" value={wishText}
              onChange={e => { setWishText(e.target.value); setWishDish(null) }}
              onKeyDown={e => e.key === 'Enter' && canSubmit && handleSubmit()}
              placeholder="Gerichtsname eingeben…"
              autoFocus
              style={{ fontSize: 12, padding: '6px 10px', border: '1px solid #ddd', borderRadius: 6, outline: 'none' }}
            />
          )}

          {/* Aus Vorrat */}
          {wishMode === 'vorrat' && (
            vorratIngredient ? (
              <>
                <button onClick={() => { setVorratIngredient(null); setRemySuggestions([]) }}
                  style={{ fontSize: 11, color: '#888', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 0', textAlign: 'left' }}
                >
                  ← Zurück zur Vorratsliste
                </button>
                <div style={{ fontSize: 11, color: '#555', marginBottom: 2 }}>
                  Rémy schlägt Gerichte mit {vorratIngredient.emoji} <strong>{vorratIngredient.name}</strong> vor:
                </div>
                {remyLoading ? (
                  <div style={{ textAlign: 'center', padding: '10px 0', fontSize: 12, color: '#aaa' }}>🐀 Rémy denkt nach…</div>
                ) : remySuggestions.length === 0 ? (
                  <div style={{ fontSize: 11, color: '#bbb', textAlign: 'center', padding: '6px 0' }}>
                    Keine Vorschläge – bitte erneut versuchen
                    <button onClick={() => fetchRemyForVorrat(vorratIngredient)} style={{ display: 'block', margin: '6px auto 0', fontSize: 11, color: '#1D9E75', background: 'none', border: 'none', cursor: 'pointer' }}>↺ Nochmal</button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {remySuggestions.map((s, i) => {
                      const selected = wishDish?.name === s.name
                      return (
                        <button key={i}
                          onClick={() => setWishDish(selected ? null : { name: s.name, emoji: s.emoji })}
                          style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', border: '1px solid', borderColor: selected ? '#1D9E75' : '#eee', borderRadius: 8, background: selected ? '#E1F5EE' : 'white', cursor: 'pointer', textAlign: 'left' }}
                        >
                          <span style={{ fontSize: 16 }}>{s.emoji}</span>
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: 12, fontWeight: 600, color: '#111' }}>{s.name}</div>
                            <div style={{ fontSize: 10, color: '#999' }}>{s.info}</div>
                          </div>
                          <span style={{ fontSize: 10, color: '#bbb' }}>{s.minuten} min</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </>
            ) : stockItems.length === 0 ? (
              <div style={{ fontSize: 11, color: '#bbb', textAlign: 'center', padding: '6px 0' }}>Nichts im Vorrat eingetragen</div>
            ) : (
              <div style={{ maxHeight: 140, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3 }}>
                {stockItems.map(item => (
                  <button key={item.id}
                    onClick={() => { setVorratIngredient({ name: item.name, emoji: item.emoji }); fetchRemyForVorrat({ name: item.name, emoji: item.emoji }) }}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', border: '1px solid #eee', borderRadius: 6, background: 'white', cursor: 'pointer', textAlign: 'left' }}
                  >
                    <span style={{ fontSize: 15 }}>{item.emoji}</span>
                    <span style={{ flex: 1, fontSize: 12, color: '#333' }}>{item.name}</span>
                    <span style={{ fontSize: 10, color: '#bbb' }}>{item.menge}</span>
                  </button>
                ))}
              </div>
            )
          )}

          {/* Rémy-Vorschläge */}
          {wishMode === 'remy' && (
            remyLoading ? (
              <div style={{ textAlign: 'center', padding: '10px 0', fontSize: 12, color: '#aaa' }}>🐀 Rémy denkt nach…</div>
            ) : remySuggestions.length === 0 ? (
              <div style={{ fontSize: 11, color: '#bbb', textAlign: 'center', padding: '6px 0' }}>
                Keine Vorschläge – bitte erneut versuchen
                <button onClick={() => fetchRemy('remy')} style={{ display: 'block', margin: '6px auto 0', fontSize: 11, color: '#1D9E75', background: 'none', border: 'none', cursor: 'pointer' }}>↺ Nochmal</button>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {remySuggestions.map((s, i) => {
                  const selected = wishDish?.name === s.name
                  return (
                    <button key={i}
                      onClick={() => setWishDish(selected ? null : { name: s.name, emoji: s.emoji })}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', border: '1px solid', borderColor: selected ? '#1D9E75' : '#eee', borderRadius: 8, background: selected ? '#E1F5EE' : 'white', cursor: 'pointer', textAlign: 'left' }}
                    >
                      <span style={{ fontSize: 16 }}>{s.emoji}</span>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: '#111' }}>{s.name}</div>
                        <div style={{ fontSize: 10, color: '#999' }}>{s.info}</div>
                      </div>
                      <span style={{ fontSize: 10, color: '#bbb' }}>{s.minuten} min</span>
                    </button>
                  )
                })}
              </div>
            )
          )}

<div style={{ display: 'flex', gap: 6 }}>
            <button
              onClick={handleSubmit} disabled={!canSubmit}
              style={{ flex: 1, padding: '7px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: canSubmit ? 'pointer' : 'default', opacity: canSubmit ? 1 : 0.45 }}
            >
              Speichern
            </button>
            <button onClick={onClose}
              style={{ padding: '7px 12px', background: 'white', border: '1px solid #ddd', borderRadius: 6, fontSize: 12, cursor: 'pointer', color: '#666' }}
            >
              ✕
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// RecipeModal extracted to app/RecipeModal.tsx

function MealRow({ entry, slot, onSelect, hasRecipe, onChefChange, onReplan, personNames, members: mems }: {
  entry: WeekPlanEntry | null
  slot: 'Mittag' | 'Abend'
  onSelect?: () => void
  hasRecipe?: boolean
  onChefChange?: (chef: Chef) => void
  onReplan?: () => void
  personNames?: Record<Chef, string>
  members?: import('../lib/state').FamilyMember[]
}) {
  const [editing, setEditing] = useState(false)
  const icon = slot === 'Mittag' ? '🌞' : '🌙'
  if (!entry) {
    return (
      <div className="slot-empty">
        <span style={{ fontSize: 11 }}>{icon}</span>
        <span style={{ fontSize: 12 }}>{slot} · noch nicht geplant</span>
      </div>
    )
  }
  const cfg = buildMemberCfg(mems ?? DEFAULT_MEMBERS)
  const c = cfg[entry.chef] ?? Object.values(cfg)[0]
  const canEdit = !!onChefChange && !!personNames && !!mems
  return (
    <div>
      <div className="meal-row">
        <span style={{ fontSize: 20 }}>{entry.emoji}</span>
        <div
          style={{ flex: 1, cursor: hasRecipe ? 'pointer' : 'default' }}
          onClick={hasRecipe ? onSelect : undefined}
        >
          <div style={{ fontSize: 13, fontWeight: 600, color: '#111' }}>
            {entry.gericht}
            {hasRecipe && <span style={{ fontSize: 11, color: '#bbb', marginLeft: 4 }}>›</span>}
          </div>
          <div style={{ fontSize: 11, color: '#888' }}>{entry.minuten} min</div>
        </div>
        {canEdit && (
          <button
            onClick={() => setEditing(e => !e)}
            title="Gericht ändern"
            style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 13, color: editing ? '#1D9E75' : '#ccc', lineHeight: 1, padding: '0 2px' }}
          >✏️</button>
        )}
        <div className="chef-b" style={{ background: c.bg, color: c.c }}>{entry.chef}</div>
        <span className={`badge${slot === 'Mittag' ? ' mid' : ''}`}>{icon}</span>
      </div>
      {editing && canEdit && (
        <div style={{ background: '#f9f9f9', borderTop: '1px solid #eee', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#aaa' }}>Koch ändern</div>
          <ChefPicker current={entry.chef} onSelect={chef => { onChefChange!(chef); setEditing(false) }} personNames={personNames!} members={mems!} />
          {onReplan && (
            <button
              onClick={() => { onReplan(); setEditing(false) }}
              style={{ padding: '7px 12px', border: '1px solid #ddd', borderRadius: 8, background: 'white', cursor: 'pointer', fontSize: 12, color: '#555', textAlign: 'left' }}
            >
              ↺ Rémy neu vorschlagen (ganzer Tag)
            </button>
          )}
        </div>
      )}
    </div>
  )
}
