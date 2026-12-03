'use client'
import { useState, useEffect, useRef } from 'react'
import { loadWeekPlan, saveWeekPlan, saveAttendance, saveShoppingList, saveProposals, saveWochenchef, savePlanConfirmed, saveShopDone, saveShoppingDays, saveShoppingPersons, loadLastDishes, getMondayIso, getNextMondayIso, saveWeekStart, loadNextWeekData, saveNextWeekData, activateNextWeek, buildDefaultAttendance, getPersonCountForSlot, getMissingPlanEntries, ensureMissingRecipes, repairStubSlots, saveMealsDataOnly, dryRunActivateNextWeek } from '../lib/mealLogic'
import type { WochenwechselProbeErgebnis } from '../lib/mealLogic'
import { migrateMealsDataAddSlotKeys, getMeal, mealsKey, isFullRecipe } from '../lib/mealsDataUtils'
import { loadFreezerItems, loadPantryItems, getFreezerListString, getPantryListString } from '../lib/freezerLogic'
import { loadFamilyProfile, saveFamilyProfile, saveShoppingConfig, applyChefStats, incrementWochenchefStat, DEFAULT_MEMBERS, buildFamilyPrompt } from '../lib/familyLogic'
import { generateShoppingList, rescaleShoppingListMengen } from '../lib/shoppingLogic'
import { signOut, onAuthChange, SETUP_NEEDED } from '../lib/auth'
import { fixAllergenPairQuantities } from '../lib/allergenUtils'
import { saveIdentity, saveDataCache, loadDataCache, appendPendingOps, loadPendingOps, clearPendingOps, addDeletedIds, loadDeletedIds, clearDeletedIds, clearAllOfflineData, type PendingOp } from '../lib/offlineCache'
import { mergeShoppingLists, applyPendingOps } from '../lib/shoppingMerge'
import { supabase, getFamilyId } from '../lib/supabase'
import { loadRezeptbuch, saveRezeptToBook, updateRezeptInBook, deleteRezeptFromBook, toggleFavoritInBook, markGekochtInBook, autoSaveRezeptToBook, setVermeidenByName } from '../lib/rezeptbuchLogic'
import { loadSpecialDays } from '../lib/specialDaysLogic'
import { loadDishRatings, saveDishRating, computeRatingAvg, type DishRating } from '../lib/dishRatingsLogic'
import type { WeekPlanEntry, Rezept, FreezerItem, PantryItem, ShoppingItem, Tab, Wish, Chef, FamilyProfile, DayAttendance, ChangeProposal, NextWeekData, NextWeekWish, MemberRole, PlanSettings, WochenSlot, RezeptbuchEntry, BesondererTag } from '../lib/state'
import LoginScreen from './LoginScreen'
import RegisterScreen from './RegisterScreen'
import SetupScreen from './SetupScreen'
import WocheScreen from './WocheScreen'
import VorraeteScreen from './VorraeteScreen'
import EinkaufScreen from './EinkaufScreen'
import ProfilScreen from './ProfilScreen'
import MehrScreen from './MehrScreen'
import OnboardingWizard from './OnboardingWizard'

// Session-Lock: Reparatur + Recovery laufen pro Sitzung genau einmal
let _stubRepairDone = false

export default function FamilyPlateApp() {
  const [currentUser, setCurrentUser] = useState<Chef | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [dataLoading, setDataLoading] = useState(false)
  const lastAuthUser = useRef<Chef | null>(null)

  const [familyProfile, setFamilyProfile] = useState<FamilyProfile | null>(null)
  const [editingWithProfile, setEditingWithProfile] = useState<FamilyProfile | null>(null)
  const [currentMemberRole, setCurrentMemberRole] = useState<MemberRole>('member')
  const [attendance, setAttendance] = useState<DayAttendance[]>([])
  const [attendanceConfirmed, setAttendanceConfirmed] = useState<Chef[]>([])
  const [weekPlan, setWeekPlan] = useState<WeekPlanEntry[]>([])
  const [mealsData, setMealsData] = useState<Record<string, Rezept>>({})
  const [mittagsloseTage, setMittagsloseTage] = useState<string[]>([])
  const [planWE, setPlanWE] = useState(false)
  const [planSettings, setPlanSettings] = useState<PlanSettings | null>(null)
  const [freezerItems, setFreezerItems] = useState<FreezerItem[]>([])
  const [pantryItems, setPantryItems] = useState<PantryItem[]>([])
  const [wishes, setWishes] = useState<Wish[]>([])
  const [shoppingList, setShoppingList] = useState<ShoppingItem[]>([])
  const [proposals, setProposals] = useState<ChangeProposal[]>([])
  const [activeWochenchef, setActiveWochenchef] = useState<Chef>('')
  const [planConfirmed, setPlanConfirmed] = useState(false)
  const [shopDone, setShopDone] = useState(false)
  const [shoppingDays, setShoppingDays] = useState<string[]>([])
  const [shoppingPersons, setShoppingPersons] = useState<Record<string, Chef>>({})
  const [lastDishes, setLastDishes] = useState<string[]>([])
  const [weekStart, setWeekStart] = useState<string | null>(null)
  const [nextWeekStart, setNextWeekStart] = useState<string | null>(null)
  const [nextWeekData, setNextWeekData] = useState<NextWeekData | null>(null)
  // Ref für handleNextWeekDataChange: vermeidet stale-closure bei async Background-Callbacks
  const nextWeekDataRef = useRef<NextWeekData | null>(null)
  nextWeekDataRef.current = nextWeekData
  const [memberStatuses, setMemberStatuses] = useState<{ kuerzel: string; role: string; isLinked: boolean }[]>([])
  const [wocheInitView, setWocheInitView] = useState<'home' | 'attendance'>('home')
  const [rezeptbuchEntries, setRezeptbuchEntries] = useState<RezeptbuchEntry[]>([])
  const [specialDays, setSpecialDays] = useState<BesondererTag[]>([])
  const [dishRatings, setDishRatings] = useState<DishRating[]>([])
  const [nwRecipeGenProgress, setNwRecipeGenProgress] = useState<{ done: number; total: number } | null>(null)
  const [activeTab, setActiveTab] = useState<Tab>('woche')
  const [authView, setAuthView] = useState<'login' | 'register'>('login')
  const [profileSaveError, setProfileSaveError] = useState<string | null>(null)
  const [profileLoadError, setProfileLoadError] = useState(false)
  const [loadTrigger, setLoadTrigger] = useState(0)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const [wochenwechselAbbruch, setWochenwechselAbbruch] = useState<string | null>(null)
  const [isOffline, setIsOffline] = useState(false)
  const [offlineCachedAt, setOfflineCachedAt] = useState<string | null>(null)
  const [syncDone, setSyncDone] = useState(false)
  const [pendingCount, setPendingCount] = useState(0)
  const [swUpdateWaiting, setSwUpdateWaiting] = useState(false)
  const lastDbShoppingListRef = useRef<ShoppingItem[]>([])
  const lastFocusReloadRef = useRef<number>(0)
  const pendingRealtimeRef = useRef(false)
  const latestRef = useRef({ currentUser, shoppingList, weekPlan, mealsData, wishes, familyProfile })
  latestRef.current = { currentUser, shoppingList, weekPlan, mealsData, wishes, familyProfile }

  useEffect(() => {
    return onAuthChange(chef => {
      const prev = lastAuthUser.current
      lastAuthUser.current = chef
      setCurrentUser(chef)
      setAuthChecked(true)
      if (chef && chef !== SETUP_NEEDED) {
        // Only start the loading spinner when the user actually changes (avoids
        // re-firing on TOKEN_REFRESHED / SIGNED_IN after data is already loaded)
        if (prev !== chef) setDataLoading(true)
      } else if (!chef) {
        setDataLoading(false)
        setActiveTab('woche')
        setAuthView('login')
        setWeekPlan([])
        setMealsData({})
        setWishes([])
        setFreezerItems([])
        setPantryItems([])
        setShoppingList([])
        setFamilyProfile(null)
        setCurrentMemberRole('member')
        setProposals([])
        setActiveWochenchef('')
        setPlanConfirmed(false)
        setShopDone(false)
        setMemberStatuses([])
        setIsOffline(false)
        setPendingCount(0)
      }
    })
  }, [])

  useEffect(() => {
    if (!currentUser || currentUser === SETUP_NEEDED) return
    const doLoad = async () => {
      setProfileLoadError(false)

      // Offline-Fallback: Lade aus dem Cache, wenn kein Netz vorhanden ist
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const cache = loadDataCache()
        if (cache) {
          setShoppingList(cache.shoppingList)
          lastDbShoppingListRef.current = cache.shoppingList
          setWeekPlan(cache.weekPlan)
          setMealsData(cache.mealsData)
          if (cache.familyProfile) setFamilyProfile(cache.familyProfile)
          if (cache.activeWochenchef !== undefined) setActiveWochenchef(cache.activeWochenchef as Chef)
          if (cache.planConfirmed !== undefined) setPlanConfirmed(cache.planConfirmed)
          if (cache.shopDone !== undefined) setShopDone(cache.shopDone)
          if (cache.weekStart !== undefined) setWeekStart(cache.weekStart ?? null)
          if (cache.attendance?.length) setAttendance(cache.attendance)
          if (cache.attendanceConfirmed?.length) setAttendanceConfirmed(cache.attendanceConfirmed as Chef[])
          if (cache.wishes?.length) setWishes(cache.wishes)
          if (cache.proposals?.length) setProposals(cache.proposals)
          if (cache.planSettings !== undefined) setPlanSettings(cache.planSettings ?? null)
          if (cache.mittagsloseTage?.length) setMittagsloseTage(cache.mittagsloseTage)
          if (cache.planWE !== undefined) setPlanWE(cache.planWE)
          if (cache.nextWeekStart !== undefined) setNextWeekStart(cache.nextWeekStart ?? null)
          if (cache.nextWeekData !== undefined) setNextWeekData(cache.nextWeekData ?? null)
          if (cache.memberStatuses?.length) setMemberStatuses(cache.memberStatuses)
          if (cache.currentMemberRole) setCurrentMemberRole(cache.currentMemberRole)
          if (cache.shoppingDays?.length) setShoppingDays(cache.shoppingDays)
          if (cache.shoppingPersons) setShoppingPersons(cache.shoppingPersons)
          setOfflineCachedAt(cache.savedAt)
          setIsOffline(true)
          setPendingCount(loadPendingOps().length)
          setDataLoading(false)
          return
        }
        setProfileLoadError(true)
        setDataLoading(false)
        return
      }

      const [loaded, freezer, pantry, profile, nwLoaded, roleData, memberSts] = await Promise.all([
        loadWeekPlan(), loadFreezerItems(), loadPantryItems(), loadFamilyProfile(), loadNextWeekData(),
        supabase.from('family_members').select('role').eq('family_id', getFamilyId()).eq('kuerzel', currentUser!).maybeSingle(),
        (async (): Promise<{ kuerzel: string; role: string; isLinked: boolean }[]> => {
          try {
            const { data: { session } } = await supabase.auth.getSession()
            if (!session?.access_token) return []
            const res = await fetch('/api/members/list', { headers: { Authorization: `Bearer ${session.access_token}` } })
            if (!res.ok) return []
            const json = await res.json() as { members?: { kuerzel: string; role: string; isLinked: boolean }[] }
            return json.members ?? []
          } catch { return [] }
        })(),
      ])
      let planData = loaded
      let nwData = nwLoaded
      let latestProfile = profile

      // Guard: loadFamilyProfile() gibt bei Netzwerk-/Auth-Fehler null zurück (wirft nicht).
      // Null-Profil für einen angemeldeten Nutzer bedeutet immer einen Ladefehler –
      // nie Onboarding zeigen. Cache als Fallback, sonst Fehlermeldung.
      if (!latestProfile) {
        const cachedFp = loadDataCache()?.familyProfile
        if (cachedFp) {
          latestProfile = cachedFp
        } else {
          setProfileLoadError(true)
          setDataLoading(false)
          return
        }
      }

      // Auto-activate next week when the stored weekStart is from a past week
      if (loaded.weekStart && loaded.weekStart < getMondayIso()) {
        const { nextWeekData: activatedNwd, aborted: wechselAbbruch } = await activateNextWeek()
        if (wechselAbbruch) {
          setWochenwechselAbbruch(wechselAbbruch)
          // Daten bleiben unverändert; App lädt weiter mit dem aktuellen DB-Stand
        } else {
          // Entwurf in localStorage retten → wird in WocheScreen als pendingPlan wiederhergestellt
          if (activatedNwd?.isDraft === true && activatedNwd.plan?.length) {
            try {
              localStorage.setItem('fp_pendingPlan', JSON.stringify(activatedNwd.plan))
              localStorage.setItem('fp_pendingPlanMeals', JSON.stringify(activatedNwd.mealsData ?? {}))
            } catch {}
          }
          if (latestProfile && loaded.wochenchef && (latestProfile.members ?? []).some(m => m.id === loaded.wochenchef)) {
            const inc = await incrementWochenchefStat(loaded.wochenchef as Chef, loaded.weekStart, latestProfile).catch(() => null)
            if (inc) latestProfile = inc
          }
          const [reloaded, nwReloaded] = await Promise.all([loadWeekPlan(), loadNextWeekData()])
          planData = reloaded
          nwData = nwReloaded
          const memberList = latestProfile?.members ?? []
          if (memberList.length > 0 && !memberList.some(m => m.id === planData.wochenchef)) {
            const prevChef = loaded.wochenchef
            const ownerKuerzel = memberSts.find(s => s.role === 'owner')?.kuerzel
            const eligibleList = memberSts.length > 0
              ? memberList.filter(m => { const s = memberSts.find(x => x.kuerzel === m.id); return !!(s?.isLinked && s.role !== 'parent') })
              : []
            const candidateList = eligibleList.length > 0
              ? eligibleList
              : (ownerKuerzel ? memberList.filter(m => m.id === ownerKuerzel) : memberList)
            const fallback = ([...candidateList]
              .sort((a, b) => (a.wochenchefStat?.count ?? 0) - (b.wochenchefStat?.count ?? 0))
              .find(m => m.id !== prevChef) ?? candidateList[0])?.id as Chef | undefined
            if (fallback) {
              await saveWochenchef(fallback)
              planData = { ...planData, wochenchef: fallback }
            }
          }
        }
      }
      const { plan, mealsData: md, wishes: w, attendance: att, attendanceConfirmed: ac, shoppingList: sl, proposals: pr, wochenchef: wc, planConfirmed: pc, shopDone: sd, shoppingDays: sd2, shoppingPersons: sp, weekStart: ws, planSettings: ps } = planData
      const { nextWeekStart: nws, nextWeekData: nwd } = nwData

      // Derive effective planWE from plan entries when planSettings is null (already-planned weeks)
      const effectivePlanWE = ps?.planWE ?? plan.some(e => e.tag === 'Samstag' || e.tag === 'Sonntag')
      const effectiveMtl = ps?.mittagsloseTage ?? []

      // localStorage migration: only when planSettings is null and no plan exists yet
      let resolvedPs = ps
      if (ps === null && plan.length === 0) {
        try {
          const lsMt = localStorage.getItem('fp_mittagsloseTage')
          const lsPw = localStorage.getItem('fp_planWE')
          if (lsMt !== null || lsPw !== null) {
            const migSettings: PlanSettings = {
              mittagsloseTage: lsMt ? JSON.parse(lsMt) as string[] : [],
              planWE: lsPw !== null ? lsPw !== 'false' : false,
            }
            const { data: { session: sess } } = await supabase.auth.getSession()
            if (sess?.access_token) {
              fetch('/api/plan-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sess.access_token}` },
                body: JSON.stringify({ settings: migSettings, weekType: 'current' }),
              }).catch(() => {})
              try { localStorage.removeItem('fp_mittagsloseTage'); localStorage.removeItem('fp_planWE') } catch {}
              resolvedPs = migSettings
            }
          }
        } catch {}
      }

      let resolvedAtt = att
      if (att.length === 0 && plan.length === 0 && latestProfile) {
        resolvedAtt = buildDefaultAttendance(latestProfile.members, latestProfile.defaultMealConfig, latestProfile.defaultPlanWE)
        saveAttendance(resolvedAtt, []).catch(() => {})
      }
      setWeekPlan(plan)
      // Migration + Stub-Reparatur (kein fire-and-forget – wird im _stubRepairDone-Block gespeichert)
      const migratedMd = migrateMealsDataAddSlotKeys(plan, md)

      // Deterministischer Allergen-Mengen-Fix für CW-Rezepte (kein KI-Aufruf)
      let allergenFixedMd = migratedMd
      let allergenFixedSl = sl
      for (const entry of plan) {
        if (!entry.gericht) continue
        const rezept = getMeal(allergenFixedMd, entry.tag, entry.slot as WochenSlot, entry.gericht)
        if (!rezept?.personenAnzahl || !isFullRecipe(rezept)) continue
        const { zutaten: fz, changed } = fixAllergenPairQuantities(rezept.zutaten, rezept.personenAnzahl)
        if (!changed) continue
        const slotK = mealsKey(entry.tag, entry.slot as WochenSlot)
        allergenFixedMd = { ...allergenFixedMd }
        if (allergenFixedMd[slotK]) allergenFixedMd[slotK] = { ...allergenFixedMd[slotK], zutaten: fz }
        if (allergenFixedMd[entry.gericht]) allergenFixedMd[entry.gericht] = { ...allergenFixedMd[entry.gericht], zutaten: fz }
        allergenFixedSl = rescaleShoppingListMengen(allergenFixedSl, entry.gericht, fz)
      }
      if (allergenFixedMd !== migratedMd) {
        void saveMealsDataOnly(allergenFixedMd, 'fixAllergenPairs-cw')
        void saveShoppingList(allergenFixedSl)
      }

      setMealsData(allergenFixedMd)
      setWishes(w)
      setAttendance(resolvedAtt)
      setAttendanceConfirmed(ac)
      setShoppingList(allergenFixedSl)
      setProposals(pr)
      setActiveWochenchef(wc)
      setPlanConfirmed(pc)
      setShopDone(sd)
      setShoppingDays(sd2)
      setShoppingPersons(sp)
      setWeekStart(ws)
      setNextWeekStart(nws)
      let effectiveNwd = nwd
      if (nwd?.plan && nwd?.mealsData) {
        const migratedNwMeals = migrateMealsDataAddSlotKeys(nwd.plan, nwd.mealsData)

        // Deterministischer Allergen-Mengen-Fix für NW-Rezepte (kein KI-Aufruf)
        let allergenFixedNwMeals = migratedNwMeals
        let allergenFixedNwList = nwd.shoppingList ?? []
        let nwAllergenChanged = false
        for (const entry of nwd.plan) {
          if (!entry.gericht) continue
          const rezept = getMeal(allergenFixedNwMeals, entry.tag, entry.slot as WochenSlot, entry.gericht)
          if (!rezept?.personenAnzahl || !isFullRecipe(rezept)) continue
          const { zutaten: fz, changed } = fixAllergenPairQuantities(rezept.zutaten, rezept.personenAnzahl)
          if (!changed) continue
          const slotK = mealsKey(entry.tag, entry.slot as WochenSlot)
          allergenFixedNwMeals = { ...allergenFixedNwMeals }
          if (allergenFixedNwMeals[slotK]) allergenFixedNwMeals[slotK] = { ...allergenFixedNwMeals[slotK], zutaten: fz }
          if (allergenFixedNwMeals[entry.gericht]) allergenFixedNwMeals[entry.gericht] = { ...allergenFixedNwMeals[entry.gericht], zutaten: fz }
          allergenFixedNwList = rescaleShoppingListMengen(allergenFixedNwList, entry.gericht, fz)
          nwAllergenChanged = true
        }
        if (nwAllergenChanged || migratedNwMeals !== nwd.mealsData) {
          effectiveNwd = { ...nwd, mealsData: allergenFixedNwMeals, ...(nwAllergenChanged ? { shoppingList: allergenFixedNwList } : {}) }
        }
        if (nwAllergenChanged) void saveNextWeekData(nws ?? getNextMondayIso(), effectiveNwd!)
        setNextWeekData(effectiveNwd)
      }
      setPlanSettings(resolvedPs)
      setMittagsloseTage(resolvedPs?.mittagsloseTage ?? effectiveMtl)
      setPlanWE(resolvedPs?.planWE ?? effectivePlanWE)
      setFreezerItems(freezer)
      setPantryItems(pantry)
      setFamilyProfile(latestProfile)
      setCurrentMemberRole((roleData.data?.role as MemberRole | null) ?? 'member')
      setMemberStatuses(memberSts)
      setIsOffline(false)
      lastDbShoppingListRef.current = sl
      saveDataCache({
        shoppingList: sl,
        weekPlan: plan,
        mealsData: migratedMd,
        familyProfile: latestProfile,
        savedAt: new Date().toISOString(),
        activeWochenchef: wc,
        planConfirmed: pc,
        shopDone: sd,
        weekStart: ws ?? null,
        attendance: resolvedAtt,
        attendanceConfirmed: ac,
        wishes: w,
        proposals: pr,
        planSettings: resolvedPs,
        mittagsloseTage: resolvedPs?.mittagsloseTage ?? effectiveMtl,
        planWE: resolvedPs?.planWE ?? effectivePlanWE,
        nextWeekStart: nws ?? null,
        nextWeekData: effectiveNwd ?? null,
        memberStatuses: memberSts,
        currentMemberRole: (roleData.data?.role as MemberRole | null) ?? 'member',
        shoppingDays: sd2,
        shoppingPersons: sp,
      })
      saveIdentity({ familyId: getFamilyId(), kuerzel: currentUser! })
      loadLastDishes().then(setLastDishes).catch(() => {})
      loadRezeptbuch().then(entries => { if (entries !== null) setRezeptbuchEntries(entries) }).catch(() => {})
      loadDishRatings().then(setDishRatings).catch(() => {})
      loadSpecialDays().then(setSpecialDays).catch(() => {})
      // Einmaliger sequenzieller Start-Lauf (pro Sitzung):
      // Reparatur (via Migration bereits im Speicher) → Recovery auf repariertem Stand → EIN saveWeekPlan
      if (!_stubRepairDone) {
        _stubRepairDone = true

        // NW-Reparatur: separate Spalte, eigener Save
        if (effectiveNwd && effectiveNwd !== nwd) {
          await saveNextWeekData(nws ?? getNextMondayIso(), effectiveNwd)
        }

        // Einkaufsliste für reparierte Slots aktualisieren (planConfirmed: bereits bestätigt)
        let finalMd = migratedMd
        let finalSl = sl
        if (pc) {
          const rCurrent = repairStubSlots(plan, md, sl, false)
          if (rCurrent.changed) {
            finalSl = rCurrent.shoppingList
          }
        }

        // Recovery: fehlende Rezepte nachladen (z. B. nach iOS-Hintergrund-Freeze)
        let aiCallsStarted = 0
        let missingEntries: WeekPlanEntry[] = []
        if (pc && plan.length > 0 && latestProfile) {
          const mbs = latestProfile.members.length ? latestProfile.members : DEFAULT_MEMBERS
          const fp = buildFamilyPrompt(mbs)
          const acm = mbs.filter(m => m.allergien.length > 0).map(m => ({ name: m.name, allergien: m.allergien }))
          const frzStr = getFreezerListString(freezer)
          const pntStr = getPantryListString(pantry)
          const pcCb = (t: string, s: WochenSlot) => getPersonCountForSlot(t, s, resolvedAtt, mbs)
          missingEntries = getMissingPlanEntries(plan, migratedMd, { fromToday: true })
          if (missingEntries.length > 0) {
            await ensureMissingRecipes(
              plan, migratedMd, finalSl,
              { freezerList: frzStr, pantryList: pntStr, familyPrompt: fp, getPersonCount: pcCb, allergenCheckMembers: acm, fromToday: true },
              {
                onProgress: () => {},
                onSave: async (full, newList) => {
                  // Nur Akkumulator aktualisieren; React-State + DB-Save erfolgen einmalig unten
                  finalMd = full
                  finalSl = newList
                },
                onFailed: (names) => {
                  setRecoveryError(`Rezepte nicht erstellt: ${names.join(', ')}`)
                },
                onLockFiltered: (started) => { aiCallsStarted = started },
              },
            )
          }
        }

        // Reparierten Stand vor dem Anzeigen explizit in React-State setzen
        setMealsData(finalMd)
        setShoppingList(finalSl)

        // EIN saveWeekPlan wenn sich seit dem DB-Ladestand etwas geändert hat
        const savedOnStart = finalMd !== md || finalSl !== sl
        if (savedOnStart) {
          await saveWeekPlan(plan, finalMd, w, 'FamilyPlateApp-start')
          if (finalSl !== sl) await saveShoppingList(finalSl)
        }
        console.info(`[startRecovery] fehlend: ${missingEntries.length}, KI-Aufrufe: ${aiCallsStarted}, gespeichert: ${savedOnStart ? 'ja' : 'nein'}`)
      }
      setDataLoading(false)
    }
    doLoad().catch(err => {
      console.error('Ladefehler:', err)
      setProfileLoadError(true)
      setDataLoading(false)
    })
  // loadTrigger: incremented by retry button to re-run this effect without user change
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser, loadTrigger])

  // Online / offline / visibility change handlers (registered once, use latestRef for fresh state)
  useEffect(() => {
    const handleOnline = async () => {
      setIsOffline(false)
      const { currentUser: cu, familyProfile: fp } = latestRef.current

      // Verify the Supabase session survived the offline period.
      // Some Supabase versions clear the session from localStorage when a token
      // refresh fails – in that case the user must re-authenticate.
      if (cu && cu !== SETUP_NEEDED) {
        try {
          const { data: { session } } = await supabase.auth.getSession()
          if (!session) {
            // Session was lost while offline → clear cached data and show login
            clearAllOfflineData()
            setCurrentUser(null)
            return
          }
        } catch {
          // Cannot verify right now – proceed and let the next DB call handle auth errors
        }
      }

      const ops = loadPendingOps()
      if (ops.length > 0 && cu && cu !== SETUP_NEEDED) {
        try {
          const loaded = await loadWeekPlan()
          const applied = applyPendingOps(loaded.shoppingList, ops)
          lastDbShoppingListRef.current = applied
          setShoppingList(applied)
          await saveShoppingList(applied)
          clearPendingOps()
          clearDeletedIds()
          setPendingCount(0)
          // Alle gecachten Felder erhalten; nur Einkauf+Plan aktualisieren
          const prevCache = loadDataCache()
          saveDataCache({
            ...(prevCache ?? {}),
            shoppingList: applied,
            weekPlan: loaded.plan,
            mealsData: loaded.mealsData,
            familyProfile: fp ?? prevCache?.familyProfile ?? null,
            savedAt: new Date().toISOString(),
          })
        } catch { /* Silent – nächste Verbindung versucht es erneut */ }
      }
      setSyncDone(true)
      setTimeout(() => setSyncDone(false), 2500)
      // Vollständigen Reload anstoßen: frischer Wochenchef, planConfirmed, Rollen etc.
      setLoadTrigger(t => t + 1)
    }
    const handleOffline = () => setIsOffline(true)
    const handleVisibility = async () => {
      if (document.visibilityState !== 'visible') return
      const { currentUser: cu, shoppingList: sl } = latestRef.current
      if (!navigator.onLine || !cu || cu === SETUP_NEEDED) return
      const el = document.activeElement as HTMLElement | null
      if (el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.isContentEditable) return
      const now = Date.now()
      if (now - lastFocusReloadRef.current < 30_000) return
      lastFocusReloadRef.current = now
      try {
        const loaded = await loadWeekPlan()
        const deletedIds = loadDeletedIds()
        const merged = mergeShoppingLists(loaded.shoppingList, sl, deletedIds)
        lastDbShoppingListRef.current = loaded.shoppingList
        setShoppingList(merged)
        setWeekPlan(loaded.plan)
        setMealsData(loaded.mealsData)
        setWishes(loaded.wishes)
      } catch { /* Silent */ }
    }
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Service Worker registration + update detection
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return
    navigator.serviceWorker.register('/sw.js').then(reg => {
      // A waiting SW means a new version was installed while this page was open
      if (reg.waiting) setSwUpdateWaiting(true)
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing
        if (!nw) return
        nw.addEventListener('statechange', () => {
          // Show banner only for updates (not first install), i.e. a previous SW exists
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            setSwUpdateWaiting(true)
          }
        })
      })
    }).catch(() => { /* SW registration is a progressive enhancement – ignore failures */ })
    // When the new SW takes control (after SKIP_WAITING), reload to load new assets
    navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload())
  }, [])

  // Handle messages from service worker (e.g. notification click → navigate to week tab)
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return
    function onSwMessage(event: MessageEvent) {
      if (event.data?.type === 'NAVIGATE_TAB' && event.data.tab) {
        setActiveTab(event.data.tab as Tab)
      }
    }
    navigator.serviceWorker.addEventListener('message', onSwMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage)
  }, [])

  // iOS fallback: read ?tab= URL param set by SW navigate() on notification click
  useEffect(() => {
    if (typeof window === 'undefined') return
    const VALID_TABS: Tab[] = ['woche', 'gefriertruhe', 'einkauf', 'rezepte', 'mehr']
    function applyTabParam() {
      const tab = new URLSearchParams(window.location.search).get('tab') as Tab | null
      if (tab && VALID_TABS.includes(tab)) {
        setActiveTab(tab)
        window.history.replaceState(null, '', window.location.pathname)
      }
    }
    applyTabParam()
    function onVisible() {
      if (document.visibilityState === 'visible') applyTabParam()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  // Cache-based pending nav – primary iOS fix for push notification clicks.
  // The SW writes a JSON "note" to caches('fp-nav')/'/__pending_nav' in notificationclick.
  // This survives iOS BFCache restore and start_url restrictions (unlike URL params or postMessage).
  // Checked on mount, every visibilitychange, and window focus. TTL: 2 minutes.
  useEffect(() => {
    if (typeof window === 'undefined' || !('caches' in window)) return
    const VALID_TABS: Tab[] = ['woche', 'gefriertruhe', 'einkauf', 'rezepte', 'mehr']
    const TWO_MINUTES = 2 * 60 * 1000

    async function checkPendingNav() {
      try {
        const cache = await window.caches.open('fp-nav')
        const res = await cache.match('/__pending_nav')
        if (!res) return
        const data = await res.json() as { tab: Tab; ts: number; source?: string }
        await cache.delete('/__pending_nav')
        if (Date.now() - data.ts > TWO_MINUTES) return
        if (data.tab && VALID_TABS.includes(data.tab)) {
          setActiveTab(data.tab)
          try {
            localStorage.setItem('fp_nav_log', JSON.stringify({
              ts: Date.now(), tab: data.tab, source: data.source ?? 'unknown',
            }))
          } catch {}
        }
      } catch {}
    }

    void checkPendingNav()

    function onVisible() { if (document.visibilityState === 'visible') void checkPendingNav() }
    function onFocus() { void checkPendingNav() }
    function onPageShow(e: Event) { if ((e as PageTransitionEvent).persisted) void checkPendingNav() }

    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [])

  // Trigger SW update check when app becomes visible (e.g. returning from home screen)
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return
    if (!('serviceWorker' in navigator)) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      navigator.serviceWorker.getRegistration('/sw.js').then(reg => reg?.update()).catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  // Supabase Realtime: week_plans-Änderungen anderer Geräte live empfangen.
  // Während der Nutzer tippt (offenes Input-Feld) wird die Aktualisierung zurückgestellt
  // und nach dem Verlassen des Feldes angewendet (nicht verworfen).
  useEffect(() => {
    if (!currentUser || currentUser === SETUP_NEEDED) return
    const familyId = getFamilyId()
    if (!familyId) return

    const applyUpdate = async () => {
      try {
        const loaded = await loadWeekPlan()
        const { shoppingList: currentSl } = latestRef.current
        const deletedIds = loadDeletedIds()
        const merged = mergeShoppingLists(loaded.shoppingList, currentSl, deletedIds)
        lastDbShoppingListRef.current = loaded.shoppingList
        setShoppingList(merged)
        setWeekPlan(loaded.plan)
        setMealsData(loaded.mealsData)
        setWishes(loaded.wishes)
        setActiveWochenchef(loaded.wochenchef)
        setPlanConfirmed(loaded.planConfirmed)
        setShopDone(loaded.shopDone)
        setProposals(loaded.proposals)
      } catch { /* silent */ }
    }

    const handleFocusOut = (e: FocusEvent) => {
      const el = e.target as HTMLElement
      if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable) && pendingRealtimeRef.current) {
        pendingRealtimeRef.current = false
        void applyUpdate()
      }
    }

    const channel = supabase
      .channel(`fp-week-plan-${familyId}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'week_plans', filter: `family_id=eq.${familyId}` },
        () => {
          if (typeof navigator !== 'undefined' && !navigator.onLine) return
          const el = document.activeElement as HTMLElement | null
          if (el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || el?.isContentEditable) {
            pendingRealtimeRef.current = true
            return
          }
          void applyUpdate()
        }
      )
      .subscribe()

    document.addEventListener('focusout', handleFocusOut)
    return () => {
      void supabase.removeChannel(channel)
      document.removeEventListener('focusout', handleFocusOut)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser])

  function handleSwUpdate() {
    navigator.serviceWorker.ready.then(reg => reg.waiting?.postMessage({ type: 'SKIP_WAITING' }))
  }

  async function handlePlanSettingsChange(settings: PlanSettings, weekType: 'current' | 'next') {
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) return
      const res = await fetch('/api/plan-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ settings, weekType }),
      })
      if (!res.ok) return
      if (weekType === 'current') {
        setPlanSettings(settings)
        setMittagsloseTage(settings.mittagsloseTage ?? [])
        setPlanWE(settings.planWE ?? false)
      } else {
        const merged: NextWeekData = { wishes: [], ...nextWeekData, wochenchef: nextWeekData?.wochenchef ?? activeWochenchef, planSettings: settings }
        setNextWeekData(merged)
      }
    } catch {}
  }

  async function handleWeekPlanChange(plan: WeekPlanEntry[], meals: Record<string, Rezept>) {
    setWeekPlan(plan)
    setMealsData(meals)
    await saveWeekPlan(plan, meals, wishes)
  }

  async function handleWeekPlanAndWishesChange(plan: WeekPlanEntry[], meals: Record<string, Rezept>, newWishes: Wish[]) {
    setWeekPlan(plan)
    setMealsData(meals)
    setWishes(newWishes)
    await saveWeekPlan(plan, meals, newWishes)
  }

  async function handleMealsDataChange(meals: Record<string, Rezept>) {
    setMealsData(meals)
    await saveWeekPlan(weekPlan, meals, wishes)
  }

  async function handleWishesChange(newWishes: Wish[]) {
    setWishes(newWishes)
    await saveWeekPlan(weekPlan, mealsData, newWishes)
  }

  async function handleAttendanceChange(newAttendance: DayAttendance[]) {
    setAttendance(newAttendance)
    await saveAttendance(newAttendance, attendanceConfirmed)
  }

  async function handleAttendanceConfirmedChange(newConfirmed: Chef[]) {
    setAttendanceConfirmed(newConfirmed)
    await saveAttendance(attendance, newConfirmed)
  }

  async function handleProposalsChange(newProposals: ChangeProposal[]) {
    setProposals(newProposals)
    await saveProposals(newProposals)
  }

  async function handleWochenchefChange(chef: Chef) {
    setActiveWochenchef(chef)
    await saveWochenchef(chef)
  }

  async function handlePlanConfirmedChange(confirmed: boolean) {
    setPlanConfirmed(confirmed)
    await savePlanConfirmed(confirmed)
  }

  async function handleShopDoneChange(done: boolean) {
    setShopDone(done)
    await saveShopDone(done)
  }

  async function handleShoppingDaysChange(days: string[]) {
    setShoppingDays(days)
    await saveShoppingDays(days)
  }

  async function handleShoppingPersonsChange(persons: Record<string, Chef>) {
    setShoppingPersons(persons)
    await saveShoppingPersons(persons)
  }

  async function handleShoppingProposalSubmit(proposal: ChangeProposal) {
    const updated = [...proposals, proposal]
    setProposals(updated)
    await saveProposals(updated)
  }

  async function handleShoppingListChange(list: ShoppingItem[]) {
    const newIds = new Set(list.map(i => i.id))
    const removedIds = shoppingList.filter(i => !newIds.has(i.id)).map(i => i.id)
    if (removedIds.length > 0) addDeletedIds(removedIds)

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      // Offline: Änderungen als Pending-Ops speichern und lokal anwenden
      const ops: PendingOp[] = []
      for (const item of list) {
        const prev = shoppingList.find(i => i.id === item.id)
        if (!prev || prev.erledigt !== item.erledigt || prev.name !== item.name || prev.menge !== item.menge)
          ops.push({ type: 'update', item })
      }
      for (const id of removedIds) ops.push({ type: 'delete', id, deletedAt: new Date().toISOString() })
      if (ops.length > 0) {
        appendPendingOps(ops)
        setPendingCount(loadPendingOps().length)
      }
      setShoppingList(list)
      saveDataCache({ shoppingList: list, weekPlan, mealsData, familyProfile, savedAt: new Date().toISOString() })
      return
    }

    // Online: gegen letzten bekannten DB-Stand mergen und speichern
    const deletedIds = loadDeletedIds()
    const merged = mergeShoppingLists(lastDbShoppingListRef.current, list, deletedIds)
    lastDbShoppingListRef.current = merged
    setShoppingList(merged)
    await saveShoppingList(merged)
    saveDataCache({ shoppingList: merged, weekPlan, mealsData, familyProfile, savedAt: new Date().toISOString() })
  }

  async function handleZutatenLadenChange(mapping: Record<string, string>) {
    if (!familyProfile) return
    const previous = familyProfile
    const updated: FamilyProfile = { ...familyProfile, zutatenLaden: mapping }
    setFamilyProfile(updated)
    try {
      const saved = await saveFamilyProfile(updated)
      setFamilyProfile(saved)
    } catch (err) {
      setFamilyProfile(previous)
      setProfileSaveError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.')
    }
  }

  async function handleZutatenWarengruppeChange(mapping: Record<string, string>) {
    if (!familyProfile) return
    const previous = familyProfile
    const updated: FamilyProfile = { ...familyProfile, zutatenWarengruppe: mapping }
    setFamilyProfile(updated)
    try {
      await saveShoppingConfig(mapping, familyProfile.zutatenAliase ?? {})
    } catch {
      setFamilyProfile(previous)
    }
  }

  async function handleZutatenAliasChange(aliase: Record<string, string>) {
    if (!familyProfile) return
    const previous = familyProfile
    const updated: FamilyProfile = { ...familyProfile, zutatenAliase: aliase }
    setFamilyProfile(updated)
    try {
      await saveShoppingConfig(familyProfile.zutatenWarengruppe ?? {}, aliase)
    } catch {
      setFamilyProfile(previous)
    }
  }

  async function handleLaedenChange(newLaeden: string[]) {
    if (!familyProfile) return
    const previous = familyProfile
    const updated: FamilyProfile = { ...familyProfile, laeden: newLaeden }
    setFamilyProfile(updated)
    try {
      const saved = await saveFamilyProfile(updated)
      setFamilyProfile(saved)
    } catch (err) {
      setFamilyProfile(previous)
      setProfileSaveError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.')
    }
  }

  async function handleDefaultMealConfigChange(
    defaultMealConfig: NonNullable<FamilyProfile['defaultMealConfig']>,
    defaultPlanWE: boolean,
    ernährungsVorgabe?: FamilyProfile['ernährungsVorgabe'],
  ) {
    if (!familyProfile) return
    const { data: { session } } = await supabase.auth.getSession()
    if (!session?.access_token) return
    const updated = { ...familyProfile, defaultMealConfig, defaultPlanWE, ...(ernährungsVorgabe !== undefined ? { ernährungsVorgabe } : {}) }
    setFamilyProfile(updated)
    await fetch('/api/family/save-default-meal-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ defaultMealConfig, defaultPlanWE, ...(ernährungsVorgabe !== undefined ? { ernährungsVorgabe } : {}) }),
    })
  }

  async function handleSaveToBook(rezept: Rezept) {
    if (!currentUser) return
    const saved = await saveRezeptToBook(rezept, currentUser)
    if (saved) {
      setRezeptbuchEntries(prev => {
        const idx = prev.findIndex(e => e.id === saved.id)
        if (idx >= 0) return prev.map(e => e.id === saved.id ? saved : e)
        return [saved, ...prev]
      })
    }
  }

  async function handleUpdateRezeptInBook(id: string, rezept: Rezept) {
    await updateRezeptInBook(id, rezept)
    setRezeptbuchEntries(prev => prev.map(e => e.id === id ? { ...e, rezept } : e))
  }

  async function handleToggleFavorit(id: string, isFavorit: boolean) {
    await toggleFavoritInBook(id, isFavorit)
    setRezeptbuchEntries(prev => prev.map(e => e.id === id ? { ...e, isFavorit } : e))
  }

  async function handleDeleteRezept(id: string) {
    await deleteRezeptFromBook(id)
    setRezeptbuchEntries(prev => prev.filter(e => e.id !== id))
  }

  function handleMarkGekocht(id: string) {
    void markGekochtInBook(id)
    setRezeptbuchEntries(prev => prev.map(e => e.id === id ? {
      ...e, malGekocht: e.malGekocht + 1, zuletztGekocht: new Date().toISOString().slice(0, 10)
    } : e))
  }

  async function handleRateGericht(gerName: string, sterne: number, memberOverride?: Chef, rezept?: Rezept) {
    const ratingMember = memberOverride ?? currentUser!
    const saved = await saveDishRating(gerName, ratingMember, sterne)
    if (!saved) return
    let updatedForDish: DishRating[] = []
    setDishRatings(prev => {
      const filtered = prev.filter(r => !(r.gerName.toLowerCase() === gerName.toLowerCase() && r.member === ratingMember))
      const next = [...filtered, saved]
      updatedForDish = next.filter(r => r.gerName.toLowerCase() === gerName.toLowerCase())
      return next
    })
    // Use current snapshot to compute avg (state setter is async but we computed updatedForDish above)
    const currentForDish = dishRatings.filter(r => r.gerName.toLowerCase() !== gerName.toLowerCase() || r.member !== ratingMember)
    const allForDish = [...currentForDish, saved].filter(r => r.gerName.toLowerCase() === gerName.toLowerCase())
    if (!allForDish.length) return
    const avg = allForDish.reduce((a, r) => a + r.sterne, 0) / allForDish.length
    if (avg >= 3 && rezept) {
      const bookEntry = await autoSaveRezeptToBook(gerName, rezept, currentUser!)
      if (bookEntry) setRezeptbuchEntries(prev => [bookEntry, ...prev])
    }
    if (allForDish.length >= 2 && avg <= 2) {
      await setVermeidenByName(gerName, true)
      setRezeptbuchEntries(prev => prev.map(e =>
        e.rezept.name.toLowerCase() === gerName.toLowerCase() ? { ...e, vermeiden: true } : e,
      ))
    }
  }

  async function handlePlanConfirm(confirmedEntries: WeekPlanEntry[]) {
    if (!familyProfile) return
    const today = new Date().toISOString().slice(0, 10)
    const updatedMembers = applyChefStats(familyProfile.members, confirmedEntries, today)
    const updated: FamilyProfile = { ...familyProfile, members: updatedMembers }
    setFamilyProfile(updated)
    // Set week_start to current Monday when a plan is accepted
    const monday = getMondayIso()
    setWeekStart(monday)
    await saveWeekStart(monday)
    try {
      const saved = await saveFamilyProfile(updated)
      setFamilyProfile(saved)
    } catch (err) {
      setProfileSaveError('Profil-Speichern fehlgeschlagen – Chef-Statistik nicht aktualisiert.')
      console.error('saveFamilyProfile:', err)
    }
  }

  async function handleNextWeekDataChange(data: Partial<NextWeekData>, nextMonday: string) {
    const current = nextWeekDataRef.current
    // Guard: nie einen bestätigten Plan mit plan=[] aus einem partiellen Update überschreiben
    if (current?.planConfirmed && current.plan?.length && 'plan' in data && !data.plan?.length) {
      console.warn('[handleNextWeekDataChange] SKIP: würde bestätigten Plan löschen', Object.keys(data))
      return
    }
    const merged: NextWeekData = { wishes: [], ...current, ...data, wochenchef: data.wochenchef ?? current?.wochenchef ?? activeWochenchef }
    console.info('[saveNW]', Object.keys(data).join(','), 'confirmed:', merged.planConfirmed, 'draft:', merged.isDraft, new Date().toISOString())
    setNextWeekData(merged)
    setNextWeekStart(nextMonday)
    await saveNextWeekData(nextMonday, merged)
  }

  async function handleActivateNextWeek() {
    const { weekStart: newWs, nextWeekData: nwd, aborted: wechselAbbruch } = await activateNextWeek()
    if (wechselAbbruch) {
      setWochenwechselAbbruch(wechselAbbruch)
      return
    }
    // Entwurf in localStorage retten → wird in WocheScreen als pendingPlan wiederhergestellt
    if (nwd?.isDraft === true && nwd.plan?.length) {
      try {
        localStorage.setItem('fp_pendingPlan', JSON.stringify(nwd.plan))
        localStorage.setItem('fp_pendingPlanMeals', JSON.stringify(nwd.mealsData ?? {}))
      } catch {}
    }
    // Reload full state from DB
    const loaded = await loadWeekPlan()
    let att = loaded.attendance
    const currentProfile = familyProfile
    if (att.length === 0 && currentProfile && loaded.plan.length === 0) {
      att = buildDefaultAttendance(currentProfile.members, currentProfile.defaultMealConfig, currentProfile.defaultPlanWE)
      await saveAttendance(att, [])
    }
    setWeekPlan(loaded.plan)
    setMealsData(loaded.mealsData)
    setWishes(loaded.wishes)
    setAttendance(att)
    setAttendanceConfirmed(loaded.attendanceConfirmed)
    setShoppingList(loaded.shoppingList)
    setProposals(loaded.proposals)
    setActiveWochenchef(loaded.wochenchef)
    setPlanConfirmed(loaded.planConfirmed)
    setShopDone(loaded.shopDone)
    setShoppingDays(loaded.shoppingDays)
    setShoppingPersons(loaded.shoppingPersons)
    setWeekStart(newWs ?? loaded.weekStart)
    setNextWeekStart(null)
    setNextWeekData(null)
    void nwd // used via DB reload
  }

  function handleTabChange(tab: Tab) {
    if (tab !== 'woche') setWocheInitView('home')
    setActiveTab(tab)
  }

  if (!authChecked || dataLoading) {
    return (
      <div className="phone" style={{ alignItems: 'center', justifyContent: 'center', gap: 12 }}>
        <div style={{ fontSize: 40 }}>🐀</div>
        <div style={{ fontSize: 13, color: '#aaa' }}>Lade MenuFamPlan…</div>
      </div>
    )
  }

  if (!currentUser) {
    if (authView === 'register') {
      return <RegisterScreen onBack={() => setAuthView('login')} />
    }
    return <LoginScreen onRegister={() => setAuthView('register')} />
  }

  if (currentUser === SETUP_NEEDED) {
    return <SetupScreen />
  }

  if (profileLoadError) {
    return (
      <div className="phone" style={{ alignItems: 'center', justifyContent: 'center', gap: 14, padding: '0 28px', textAlign: 'center' }}>
        <div style={{ fontSize: 44 }}>⚠️</div>
        <div style={{ fontSize: 16, fontWeight: 700, color: '#991B1B' }}>Ladefehler</div>
        <div style={{ fontSize: 13, color: '#666', lineHeight: 1.5 }}>
          MenuFamPlan konnte nicht geladen werden — möglicherweise ein Verbindungsproblem oder ein laufendes Update.
        </div>
        <button
          onClick={() => { setDataLoading(true); setLoadTrigger(t => t + 1) }}
          style={{ marginTop: 4, padding: '11px 28px', background: '#1D9E75', color: 'white', border: 'none', borderRadius: 12, fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
        >
          Erneut versuchen
        </button>
      </div>
    )
  }

  if (!familyProfile) {
    // SICHERHEIT: Onboarding ("Familie erstellen") NIEMALS offline zeigen.
    // Ein fehlgeschlagenes Laden wegen fehlender Verbindung darf nicht als
    // "keine Familie vorhanden" interpretiert werden.
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return (
        <div className="phone" style={{ alignItems: 'center', justifyContent: 'center', gap: 14, padding: '0 28px', textAlign: 'center' }}>
          <div style={{ fontSize: 44 }}>📵</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: '#374151' }}>Keine Verbindung</div>
          <div style={{ fontSize: 13, color: '#666', lineHeight: 1.5 }}>
            Familienprofil kann offline nicht geladen werden. Bitte Internetverbindung herstellen.
          </div>
        </div>
      )
    }
    return (
      <OnboardingWizard
        key="onboarding"
        ownerKuerzel={currentUser!}
        onDone={profile => {
          setFamilyProfile(profile)
          void handleWochenchefChange(currentUser!)
        }}
      />
    )
  }

  if (editingWithProfile) {
    return (
      <OnboardingWizard
        key="edit"
        initialProfile={editingWithProfile}
        onDone={profile => { setFamilyProfile(profile); setEditingWithProfile(null) }}
        onCancel={() => setEditingWithProfile(null)}
      />
    )
  }

  const members = familyProfile.members
  const currentName = members.find(m => m.id === currentUser)?.name ?? currentUser

  return (
    <div className="phone">
      {profileSaveError && (
        <div
          onClick={() => setProfileSaveError(null)}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 999, background: '#FEE2E2', borderBottom: '1px solid #FCA5A5', padding: '10px 14px', fontSize: 12, color: '#991B1B', cursor: 'pointer' }}
        >
          ⚠️ {profileSaveError}
        </div>
      )}
      {recoveryError && (
        <div style={{ background: '#FEF2F2', borderBottom: '1px solid #FECACA', padding: '8px 14px', fontSize: 12, color: '#991B1B', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span>⚠️ {recoveryError}</span>
          <button
            onClick={() => { setRecoveryError(null); _stubRepairDone = false; setLoadTrigger(t => t + 1) }}
            style={{ flexShrink: 0, padding: '4px 10px', background: '#991B1B', color: 'white', border: 'none', borderRadius: 8, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}
          >
            Nochmal versuchen
          </button>
        </div>
      )}
      {wochenwechselAbbruch && (
        <div style={{ background: '#FFFBEB', borderBottom: '1px solid #FDE68A', padding: '8px 14px', fontSize: 12, color: '#92400E', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span>⚠️ {wochenwechselAbbruch}</span>
          <button
            onClick={() => setWochenwechselAbbruch(null)}
            style={{ flexShrink: 0, padding: '4px 10px', background: '#92400E', color: 'white', border: 'none', borderRadius: 8, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}
          >
            OK
          </button>
        </div>
      )}
      <div className="statusbar">
        <span>9:41</span>
        <span>🍽 MenuFamPlan</span>
        <span style={{ fontSize: 10, color: '#aaa' }}>{currentName}</span>
      </div>
      {(isOffline || syncDone) && (
        <div style={{
          background: syncDone ? '#D1FAE5' : '#FEF9C3',
          borderBottom: `1px solid ${syncDone ? '#A7F3D0' : '#FDE68A'}`,
          padding: '7px 14px',
          fontSize: 12,
          color: syncDone ? '#065F46' : '#78350F',
          fontWeight: 500,
          lineHeight: 1.4,
        }}>
          {syncDone
            ? '✓ Wieder verbunden – alles abgeglichen'
            : pendingCount > 0
              ? `Keine Verbindung · ${pendingCount} Änderung${pendingCount !== 1 ? 'en' : ''} werden übertragen, sobald Netz vorhanden`
              : `Keine Internetverbindung – Stand: ${offlineCachedAt ? new Date(offlineCachedAt).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '…'}`
          }
        </div>
      )}
      {swUpdateWaiting && !isOffline && (
        <div
          role="button"
          onClick={handleSwUpdate}
          style={{
            background: '#EFF6FF',
            borderBottom: '1px solid #BFDBFE',
            padding: '7px 14px',
            fontSize: 12,
            color: '#1E40AF',
            fontWeight: 500,
            lineHeight: 1.4,
            cursor: 'pointer',
          }}
        >
          Neue Version verfügbar – antippen zum Laden ↺
        </div>
      )}
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: activeTab === 'woche' ? 'flex' : 'none', flex: 1, flexDirection: 'column', overflow: 'hidden', minHeight: 0 }}>
          <WocheScreen
            weekPlan={weekPlan}
            mealsData={mealsData}
            mittagsloseTage={mittagsloseTage}
            planWE={planWE}
            freezerItems={freezerItems}
            pantryItems={pantryItems}
            wishes={wishes}
            currentUser={currentUser}
            wochenchef={activeWochenchef}
            members={members}
            attendance={attendance}
            attendanceConfirmed={attendanceConfirmed}
            proposals={proposals}
            onWeekPlanChange={handleWeekPlanChange}
            onWeekPlanAndWishesChange={handleWeekPlanAndWishesChange}
            onWishesChange={handleWishesChange}
            onAttendanceChange={handleAttendanceChange}
            onAttendanceConfirmedChange={handleAttendanceConfirmedChange}
            onPlanConfirm={handlePlanConfirm}
            planConfirmed={planConfirmed}
            shopDone={shopDone}
            onProposalsChange={handleProposalsChange}
            onWochenchefChange={handleWochenchefChange}
            onPlanConfirmedChange={handlePlanConfirmedChange}
            onShopDoneChange={handleShopDoneChange}
            shoppingList={shoppingList}
            onShoppingListChange={handleShoppingListChange}
            onFreezerChange={setFreezerItems}
            onPantryChange={setPantryItems}
            initialView={wocheInitView}
            onInitialViewConsumed={() => setWocheInitView('home')}
            shoppingDays={shoppingDays}
            shoppingPersons={shoppingPersons}
            onShoppingPersonsChange={handleShoppingPersonsChange}
            lastDishes={lastDishes}
            weekStart={weekStart}
            nextWeekStart={nextWeekStart}
            nextWeekData={nextWeekData}
            onNextWeekDataChange={handleNextWeekDataChange}
            onActivateNextWeek={handleActivateNextWeek}
            planSettings={planSettings}
            onPlanSettingsChange={handlePlanSettingsChange}
            canEditSettings={currentMemberRole === 'owner' || currentMemberRole === 'admin'}
            defaultMealConfig={familyProfile?.defaultMealConfig}
            defaultPlanWE={familyProfile?.defaultPlanWE}
            memberStatuses={memberStatuses}
            onGoToMehr={() => setActiveTab('mehr')}
            rezeptbuchEntries={rezeptbuchEntries}
            onSaveToBook={handleSaveToBook}
            onMarkGekocht={handleMarkGekocht}
            dishRatings={dishRatings}
            onRateGericht={handleRateGericht}
            ernährungsVorgabe={familyProfile?.ernährungsVorgabe}
            onNwRecipeGenUpdate={setNwRecipeGenProgress}
          />
        </div>
        {activeTab === 'gefriertruhe' && (
          <VorraeteScreen
            freezerItems={freezerItems}
            pantryItems={pantryItems}
            onFreezerChange={setFreezerItems}
            onPantryChange={setPantryItems}
          />
        )}
        {activeTab === 'einkauf' && (
          <EinkaufScreen
            weekPlan={weekPlan}
            mealsData={mealsData}
            shoppingList={shoppingList}
            onShoppingListChange={handleShoppingListChange}
            onMealsDataChange={handleMealsDataChange}
            currentUser={currentUser}
            wochenchef={activeWochenchef}
            shopDone={shopDone}
            onShopDoneChange={handleShopDoneChange}
            laeden={familyProfile.laeden}
            zutatenLaden={familyProfile.zutatenLaden}
            onZutatenLadenChange={handleZutatenLadenChange}
            zutatenWarengruppe={familyProfile.zutatenWarengruppe}
            zutatenAliase={familyProfile.zutatenAliase}
            onZutatenWarengruppeChange={handleZutatenWarengruppeChange}
            onZutatenAliasChange={handleZutatenAliasChange}
            canEditSettings={currentMemberRole === 'owner' || currentMemberRole === 'admin'}
            planConfirmed={planConfirmed}
            attendance={attendance}
            shoppingDays={shoppingDays}
            nextWeekData={nextWeekData}
            freezerItems={freezerItems}
            pantryItems={pantryItems}
            members={members}
            onNextWeekDataChange={handleNextWeekDataChange}
            weekStart={weekStart}
            nextWeekStart={nextWeekStart}
            nwRecipeGenProgress={nwRecipeGenProgress}
          />
        )}
        {activeTab === 'rezepte' && (
          <ProfilScreen
            currentUser={currentUser}
            familyProfile={familyProfile}
            currentMemberRole={currentMemberRole}
            onSignOut={signOut}
            onEditProfile={(filteredProfile) => setEditingWithProfile(filteredProfile)}
          />
        )}
        {activeTab === 'mehr' && (
          <MehrScreen
            currentUser={currentUser}
            wochenchef={activeWochenchef}
            members={members}
            weekPlan={weekPlan}
            shoppingDays={shoppingDays}
            shoppingPersons={shoppingPersons}
            proposals={proposals}
            onShoppingDaysChange={handleShoppingDaysChange}
            onShoppingPersonsChange={handleShoppingPersonsChange}
            onShoppingProposalSubmit={handleShoppingProposalSubmit}
            nextWeekData={nextWeekData}
            nextWeekStart={nextWeekStart}
            onWochenchefChange={handleWochenchefChange}
            onNextWeekDataChange={handleNextWeekDataChange}
            laeden={familyProfile.laeden}
            onLaedenChange={handleLaedenChange}
            canEditSettings={currentMemberRole === 'owner' || currentMemberRole === 'admin'}
            memberStatuses={memberStatuses}
            defaultMealConfig={familyProfile.defaultMealConfig}
            defaultPlanWE={familyProfile.defaultPlanWE ?? false}
            onDefaultMealConfigChange={handleDefaultMealConfigChange}
            ernährungsVorgabe={familyProfile.ernährungsVorgabe}
            rezeptbuchEntries={rezeptbuchEntries}
            mealsData={mealsData}
            weekStart={weekStart}
            attendance={attendance}
            onRbSaveToBook={handleSaveToBook}
            onRbUpdateRezept={handleUpdateRezeptInBook}
            onRbToggleFavorit={handleToggleFavorit}
            onRbDeleteRezept={handleDeleteRezept}
            onRbMarkGekocht={handleMarkGekocht}
            dishRatings={dishRatings}
            onRbRateGericht={handleRateGericht}
            specialDays={specialDays}
            onSpecialDaysChange={setSpecialDays}
            freezerItems={freezerItems}
            pantryItems={pantryItems}
            onWochenwechselProbelauf={dryRunActivateNextWeek}
          />
        )}
      </div>
      <nav className="nav">
        <button className={`nav-tab${activeTab === 'woche' ? ' active' : ''}`} onClick={() => handleTabChange('woche')}>
          <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
          <span style={{ position: 'relative' }}>
            Woche
            {activeWochenchef === currentUser && (proposals.length > 0 || wishes.some(w => w.postConfirm)) && (
              <span style={{ position: 'absolute', top: -1, right: -8, width: 6, height: 6, borderRadius: '50%', background: '#F59E0B', display: 'inline-block' }} />
            )}
          </span>
        </button>
        <button className={`nav-tab${activeTab === 'gefriertruhe' ? ' active' : ''}`} onClick={() => handleTabChange('gefriertruhe')}>
          <svg viewBox="0 0 24 24"><path d="M20 7H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1z" /><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2" /><line x1="12" y1="12" x2="12" y2="16" /><line x1="10" y1="14" x2="14" y2="14" /></svg>
          <span>Vorräte</span>
        </button>
        <button className={`nav-tab${activeTab === 'einkauf' ? ' active' : ''}`} onClick={() => handleTabChange('einkauf')}>
          <svg viewBox="0 0 24 24"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" /><line x1="3" y1="6" x2="21" y2="6" /><path d="M16 10a4 4 0 0 1-8 0" /></svg>
          <span>Einkauf</span>
        </button>
        <button className={`nav-tab${activeTab === 'rezepte' ? ' active' : ''}`} onClick={() => handleTabChange('rezepte')}>
          <svg viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
          <span>Profil</span>
        </button>
        <button className={`nav-tab${activeTab === 'mehr' ? ' active' : ''}`} onClick={() => handleTabChange('mehr')}>
          <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>
          <span>Mehr</span>
        </button>
      </nav>
    </div>
  )
}
