import type { Chef } from './state'

export function getWochenchefUtil(woche: 'cw' | 'nw', cwChef: Chef, nwChef: Chef | undefined): Chef {
  return woche === 'cw' ? cwChef : (nwChef ?? '')
}

export function canEditWeekUtil(person: Chef, woche: 'cw' | 'nw', cwChef: Chef, nwChef: Chef | undefined, canEditSettings: boolean): boolean {
  if (canEditSettings) return true
  const chef = getWochenchefUtil(woche, cwChef, nwChef)
  return !!chef && person === chef
}

export function canEditBesonderenTag(canEditSettings: boolean): boolean {
  return canEditSettings
}

// Einzige Quelle für Gang-Edit-Rechte (Gericht festlegen/ändern/anpassen).
// Org/Eltern dürfen immer; Koch nur seinen eigenen Gang.
export function canEditGang(person: Chef, gangChef: Chef | undefined, canEditSettings: boolean): boolean {
  return canEditSettings || (!!gangChef && person === gangChef)
}
