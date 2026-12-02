/**
 * report.js — TANAPAT Monthly Budget Auto-Report
 *
 * Flow:
 *  1. โหลด .env
 *  2. Login Firebase ผ่าน REST API → ได้ idToken + uid
 *  3. อ่าน Firestore: budgets/{uid}
 *  4. คำนวณสรุปเดือนปัจจุบัน
 *  5. Render HTML → PDF ด้วย Puppeteer
 *  6. ส่งอีเมล via Gmail SMTP (nodemailer)
 *
 * Usage: node report.js
 *   --month YYYY-MM   รายงานเดือนนั้น (ค.ศ.) แทนเดือนปัจจุบัน เช่น --month 2026-12 → ธ.ค. 2569
 *   --dry-run         อ่าน Firestore + สร้าง HTML ในหน่วยความจำ แล้วหยุด (ไม่เขียนไฟล์ ไม่สร้าง PDF ไม่ส่งอีเมล)
 *   env REPORT_NOW=YYYY-MM-DD   จำลองวันที่วันนี้ (ใช้ทดสอบข้ามปี)
 *   env REPORT_FIXTURE=file.json  (เฉพาะ --dry-run) ใช้ข้อมูลจำลอง { "<docId>": { data: {...} } } แทนการ login/อ่าน Firestore จริง — docId ของ uid จำลองคือ FIXTURE
 *
 * ปี: ดูจากเดือนที่รายงาน (ไม่ตายตัว) — ปี พ.ศ. 2569 อ่าน budgets/{uid} (path เดิม) · ปีถัดไปอ่าน budgets/{uid}_{พ.ศ.}
 */

import 'dotenv/config'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import puppeteer from 'puppeteer'
import nodemailer from 'nodemailer'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ─── Constants ──────────────────────────────────────────────────────────────

const argv    = process.argv.slice(2)
const DRY_RUN = argv.includes('--dry-run')
const argVal  = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }

// "วันนี้" — จำลองได้ด้วย REPORT_NOW เพื่อทดสอบข้ามปี
const _TODAY = process.env.REPORT_NOW ? new Date(`${process.env.REPORT_NOW}T09:30:00`) : new Date()

// เดือน/ปีที่รายงาน: ค่าเริ่มต้น = เดือนปัจจุบัน (เหมือนเดิม) · --month YYYY-MM = เดือนที่ระบุ
const _monthArg = argVal('--month')
if (_monthArg && !/^\d{4}-(0[1-9]|1[0-2])$/.test(_monthArg)) { console.error('[ERROR] --month ต้องเป็นรูปแบบ YYYY-MM เช่น 2026-12'); process.exit(1) }
const REPORT_MONTH = _monthArg ? Number(_monthArg.slice(5)) - 1 : _TODAY.getMonth()
let   CE_YEAR      = _monthArg ? Number(_monthArg.slice(0, 4)) : _TODAY.getFullYear()
let   BE_YEAR      = CE_YEAR + 543
const BASE_BE      = 2569   // ปีแรกของระบบ — doc เดิม budgets/{uid}

/** doc id ใน Firestore (ต้องตรงกับ cloudDocIdOf ใน index.html) */
function budgetDocId(uid, be) {
  return be === BASE_BE ? uid : `${uid}_${be}`
}

const MONTHS_TH = [
  'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน',
  'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม',
  'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'
]

const MONTHS_SHORT = [
  'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.',
  'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.',
  'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'
]

const DAY_NAMES = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส']
const DAY_FULL  = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์']

// ─── Date Helpers ────────────────────────────────────────────────────────────

/** จำนวนวันในเดือน (month = 0-11) */
function getDaysInMonth(month) {
  return new Date(CE_YEAR, month + 1, 0).getDate()
}

/** วันแรกของเดือนตกวันอะไร (0=อา) */
function getFirstDayOfMonth(month) {
  return new Date(CE_YEAR, month, 1).getDay()
}

/** วันในสัปดาห์ของวันที่ d (0=อา) */
function getDayOfWeek(month, d) {
  return new Date(CE_YEAR, month, d).getDay()
}

/** วันอาทิตย์เท่านั้น = weekend (จ-ส = weekday ตรงกับแอป) */
function isWeekend(month, d) {
  return getDayOfWeek(month, d) === 0
}

function isCurrentMonth(month) {
  return _TODAY.getFullYear() === CE_YEAR && _TODAY.getMonth() === month
}
function startDay(month) {
  return isCurrentMonth(month) ? _TODAY.getDate() : 1
}
function remDays(month) {
  return isCurrentMonth(month) ? getDaysInMonth(month) - _TODAY.getDate() + 1 : getDaysInMonth(month)
}
function proRata(month) {
  return remDays(month) / getDaysInMonth(month)
}

// จำนวนวัน "ที่ใช้จริง" — ถ้าผู้ใช้กดแก้เองในแอป (override เก็บใน settings) ใช้ค่านั้น มิฉะนั้นคำนวณตามวันที่
// ต้องตรงกับ effWD/effWE/effFuelD/effEasyD ใน index.html เพื่อให้รายงานตรงกับหน้าเว็บ
function effWeekdays(settings, month) {
  return (settings && settings.foodWeekdayDays != null) ? Number(settings.foodWeekdayDays) : countWeekdays(month)
}
function effWeekends(settings, month) {
  return (settings && settings.foodWeekendDays != null) ? Number(settings.foodWeekendDays) : countWeekends(month)
}
function effFuelDays(settings, month) {
  return (settings && settings.fuelDays != null) ? Number(settings.fuelDays) : remDays(month)
}
function effEasyDays(settings, month) {
  return (settings && settings.easypassDays != null) ? Number(settings.easypassDays) : remDays(month)
}

/** นับวัน จ-ส (เหลือในเดือนนี้ หรือทั้งเดือนถ้าเป็นเดือนอื่น) */
function countWeekdays(month) {
  const total = getDaysInMonth(month)
  const start = startDay(month)
  let count = 0
  for (let d = start; d <= total; d++) {
    if (!isWeekend(month, d)) count++
  }
  return count
}

/** นับวัน อา (เหลือในเดือนนี้ หรือทั้งเดือนถ้าเป็นเดือนอื่น) */
function countWeekends(month) {
  const total = getDaysInMonth(month)
  const start = startDay(month)
  let count = 0
  for (let d = start; d <= total; d++) {
    if (isWeekend(month, d)) count++
  }
  return count
}

/** Format ตัวเลขใส่ comma */
function fmt(num) {
  if (!num && num !== 0) return '0'
  return Number(num).toLocaleString('th-TH', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  })
}

// ─── Firebase REST API ───────────────────────────────────────────────────────

/**
 * Login ด้วย email/password → { idToken, uid }
 */
async function firebaseLogin(email, password, apiKey) {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true })
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(`Firebase Auth failed: ${err?.error?.message || res.statusText}`)
  }

  const data = await res.json()
  return { idToken: data.idToken, uid: data.localId }
}

/**
 * อ่าน Firestore document → plain JS object
 */
async function firestoreGet(projectId, collection, docId, idToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${collection}/${docId}`
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${idToken}` }
  })

  if (res.status === 404) throw new Error(`Document ${collection}/${docId} ไม่พบใน Firestore`)
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    const e = new Error(`Firestore read failed (${res.status}): ${err?.error?.message || res.statusText}`)
    e.status = res.status
    throw e
  }

  const doc = await res.json()
  return firestoreValueToJS(doc.fields || {})
}

/**
 * แปลง Firestore REST typed value เป็น plain JS
 */
function firestoreValueToJS(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object') return value

  // Document-level fields object: { fieldName: typedValue, ... }
  // ถ้าไม่มี type key ให้ถือว่าเป็น fields object
  const typeKeys = [
    'stringValue', 'integerValue', 'doubleValue', 'booleanValue',
    'nullValue', 'arrayValue', 'mapValue', 'timestampValue', 'bytesValue',
    'referenceValue', 'geoPointValue'
  ]
  const hasTypeKey = typeKeys.some(k => k in value)

  if (!hasTypeKey) {
    // เป็น fields map → แปลงแต่ละ field
    const obj = {}
    for (const [k, v] of Object.entries(value)) {
      obj[k] = firestoreValueToJS(v)
    }
    return obj
  }

  if ('stringValue'    in value) return value.stringValue
  if ('integerValue'   in value) return parseInt(value.integerValue, 10)
  if ('doubleValue'    in value) return parseFloat(value.doubleValue)
  if ('booleanValue'   in value) return value.booleanValue
  if ('nullValue'      in value) return null
  if ('timestampValue' in value) return value.timestampValue
  if ('arrayValue'     in value) {
    return (value.arrayValue.values || []).map(firestoreValueToJS)
  }
  if ('mapValue' in value) {
    const obj = {}
    for (const [k, v] of Object.entries(value.mapValue.fields || {})) {
      obj[k] = firestoreValueToJS(v)
    }
    return obj
  }
  return null
}

// ─── Summary Calculation ─────────────────────────────────────────────────────

/**
 * ดึง default settings สำหรับเดือนที่ไม่มีข้อมูล
 */
function defaultSettings() {
  return {
    openingBalance: 0,
    salary: 0,
    foodWeekdayRate: 0,
    foodWeekendRate: 0,
    fuel: 0,
    easypass: 0,
    customItems: []
  }
}

/**
 * รวม entries จากปฏิทิน + recurring items ของเดือน
 */
function getAllMonthEntries(monthData, month, recurringItems) {
  const days = monthData?.days || {}
  const all = []
  for (const [day, entries] of Object.entries(days)) {
    if (Array.isArray(entries)) {
      entries.forEach(e => all.push({ ...e, day: Number(day) }))
    }
  }
  // เพิ่ม recurring items — ข้ามวันที่ผ่านไปแล้วในเดือนปัจจุบัน
  for (const r of (recurringItems || [])) {
    const day = Number(r.day)
    if (day > getDaysInMonth(month)) continue
    if (isCurrentMonth(month) && day < _TODAY.getDate()) continue
    all.push({ type: r.type, category: r.name, companyName: r.name,
               amount: Number(r.amount || 0), day, recurring: true, id: 'rec_' + r.id })
  }
  return all
}

/** คำนวณยอด customItem ที่ยังต้องจ่าย (รองรับ payDays) */
function custEffective(item, month) {
  const amt = Number(item.amount || 0)
  if (!isCurrentMonth(month) || !Array.isArray(item.payDays) || !item.payDays.length) return amt
  const instalment = amt / item.payDays.length
  const remaining  = item.payDays.filter(d => Number(d) >= _TODAY.getDate()).length
  return instalment * remaining
}

/**
 * คำนวณสรุปทางการเงินของเดือน m — ตรงกับ buildSummaryData ของแอป
 */
function buildSummaryData(monthData, month, recurringItems) {
  const settings = { ...defaultSettings(), ...(monthData?.settings || {}) }
  const entries  = getAllMonthEntries(monthData, month, recurringItems)

  const weekdays = effWeekdays(settings, month)
  const weekends = effWeekends(settings, month)
  const fuelDays = effFuelDays(settings, month)
  const easyDays = effEasyDays(settings, month)
  const D        = getDaysInMonth(month)

  // รายรับจาก entries (ปฏิทิน + recurring)
  const incomeEntries      = entries.filter(e => e.type === 'income')
  const totalIncomeEntries = incomeEntries.reduce((s, e) => s + Number(e.amount || 0), 0)

  // รายจ่ายจาก entries (ปฏิทิน + recurring)
  const expenseEntries      = entries.filter(e => e.type === 'expense')
  const totalExpenseEntries = expenseEntries.reduce((s, e) => s + Number(e.amount || 0), 0)

  // ค่าอาหาร × วันที่เหลือ (จ-ส และ อา เท่านั้น)
  const foodWeekdayTotal = Number(settings.foodWeekdayRate) * weekdays
  const foodWeekendTotal = Number(settings.foodWeekendRate) * weekends
  // ค่าน้ำมัน + Easypass คิดตามสัดส่วนวันที่เหลือ (แก้จำนวนวันเองได้)
  const fuelTotal        = Number(settings.fuel) * (fuelDays / D)
  const easypassTotal    = Number(settings.easypass) * (easyDays / D)
  const salaryTotal      = Number(settings.salary)

  // custom items (รองรับ payDays — นับเฉพาะงวดที่ยังไม่ถึง)
  const customItems        = settings.customItems || []
  const customIncomeItems  = customItems.filter(c => c.type === 'income')
  const customExpenseItems = customItems.filter(c => c.type === 'expense')
  const totalCustomIncome  = customIncomeItems.reduce((s, c) => s + custEffective(c, month), 0)
  const totalCustomExpense = customExpenseItems.reduce((s, c) => s + custEffective(c, month), 0)

  // ยอดรวม
  const totalIncome  = salaryTotal + totalIncomeEntries + totalCustomIncome
  const totalExpense = foodWeekdayTotal + foodWeekendTotal + fuelTotal + easypassTotal
                       + totalExpenseEntries + totalCustomExpense
  const netBalance    = totalIncome - totalExpense
  const endingBalance = Number(settings.openingBalance) + netBalance

  function groupByCategory(arr) {
    const map = {}
    arr.forEach(e => { const c = e.category || 'อื่นๆ'; map[c] = (map[c] || 0) + Number(e.amount || 0) })
    return Object.entries(map).map(([cat, total]) => ({ cat, total }))
  }

  // สรุปตามบริษัท
  const coMap = {}
  incomeEntries.forEach(e  => { const c = e.companyName || '(ไม่ระบุ)'; (coMap[c] = coMap[c] || { inc: 0, exp: 0 }).inc += Number(e.amount || 0) })
  expenseEntries.forEach(e => { const c = e.companyName || '(ไม่ระบุ)'; (coMap[c] = coMap[c] || { inc: 0, exp: 0 }).exp += Number(e.amount || 0) })
  const coRows = Object.entries(coMap).filter(([, v]) => v.inc > 0 || v.exp > 0)
    .sort((a, b) => (b[1].inc + b[1].exp) - (a[1].inc + a[1].exp))

  return {
    settings, weekdays, weekends, fuelDays, easyDays,
    salaryTotal, foodWeekdayTotal, foodWeekendTotal, fuelTotal, easypassTotal,
    customIncomeItems, customExpenseItems, totalCustomIncome, totalCustomExpense,
    incomeEntries, expenseEntries, totalIncomeEntries, totalExpenseEntries,
    totalIncome, totalExpense, netBalance, endingBalance, coRows,
    incomeByCategory:  groupByCategory(incomeEntries),
    expenseByCategory: groupByCategory(expenseEntries)
  }
}

// ─── HTML Generation ─────────────────────────────────────────────────────────

/**
 * สร้าง HTML calendar grid สำหรับเดือน m
 */
function buildCalendarHTML(monthData, month, recurringItems) {
  const days      = monthData?.days || {}
  const totalDays = getDaysInMonth(month)
  const firstDow  = getFirstDayOfMonth(month)

  // สร้าง map ของ recurring items แยกตามวัน
  const recByDay = {}
  for (const r of (recurringItems || [])) {
    const d = Number(r.day)
    if (d >= 1 && d <= totalDays) {
      if (!recByDay[d]) recByDay[d] = []
      recByDay[d].push(r)
    }
  }

  const cells = []
  for (let i = 0; i < firstDow; i++) cells.push(null)
  for (let d = 1; d <= totalDays; d++) cells.push(d)
  while (cells.length % 7 !== 0) cells.push(null)

  const rows = []
  for (let r = 0; r < cells.length; r += 7) rows.push(cells.slice(r, r + 7))

  const headerCells = DAY_NAMES.map((name, i) => {
    const cls = i === 0 ? 'color:#e53e3e' : i === 6 ? 'color:#dd6b20' : 'color:#4a5568'
    return `<th style="padding:6px 2px;text-align:center;font-size:11px;font-weight:700;${cls}">${name}</th>`
  }).join('')

  const rowsHTML = rows.map(row => {
    const cells = row.map(day => {
      if (!day) return `<td style="border:1px solid #e2e8f0;height:70px;background:#f8fafc"></td>`

      const dow   = getDayOfWeek(month, day)
      const isSun = dow === 0
      const isSat = dow === 6

      const calEntries = Array.isArray(days[String(day)]) ? days[String(day)] : []
      const recEntries = (recByDay[day] || []).map(r => ({ type: r.type, companyName: r.name, amount: Number(r.amount || 0), recurring: true }))
      const allEntries = [...calEntries, ...recEntries]

      const incomeAmt  = allEntries.filter(e => e.type === 'income').reduce((s, e) => s + Number(e.amount || 0), 0)
      const expenseAmt = allEntries.filter(e => e.type === 'expense').reduce((s, e) => s + Number(e.amount || 0), 0)

      const bg       = isSun ? '#fff5f5' : isSat ? '#fffaf0' : '#ffffff'
      const numColor = isSun ? '#e53e3e' : isSat ? '#dd6b20' : '#2d3748'

      // แสดงชื่อบริษัท/รายการในเซลล์
      const entryLines = allEntries.slice(0, 4).map(e => {
        const label = e.companyName || e.category || 'รายการ'
        const color = e.type === 'income' ? '#276749' : '#c53030'
        const sign  = e.type === 'income' ? '+' : '-'
        const icon  = e.recurring ? '🔁' : ''
        return `<div style="color:${color};font-size:8px;line-height:1.3;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${icon}${label} ${sign}${fmt(e.amount)}</div>`
      }).join('')
      const moreHTML = allEntries.length > 4
        ? `<div style="color:#a0aec0;font-size:8px">+${allEntries.length - 4} รายการ…</div>` : ''

      return `
        <td style="border:1px solid #e2e8f0;min-height:70px;background:${bg};vertical-align:top;padding:4px">
          <div style="font-size:12px;font-weight:700;color:${numColor};margin-bottom:2px">${day}</div>
          ${entryLines}${moreHTML}
        </td>`
    }).join('')
    return `<tr>${cells}</tr>`
  }).join('')

  return `
    <table style="width:100%;border-collapse:collapse;table-layout:fixed">
      <thead><tr>${headerCells}</tr></thead>
      <tbody>${rowsHTML}</tbody>
    </table>`
}

/**
 * สร้าง HTML สรุปรายได้-รายจ่าย
 */
function buildSummaryHTML(summary, month) {
  const {
    settings, weekdays, weekends, fuelDays, easyDays,
    salaryTotal, foodWeekdayTotal, foodWeekendTotal, fuelTotal, easypassTotal,
    customIncomeItems, customExpenseItems,
    totalCustomIncome, totalCustomExpense,
    totalIncomeEntries, totalExpenseEntries,
    incomeByCategory, expenseByCategory,
    incomeEntries, expenseEntries, coRows,
    totalIncome, totalExpense, netBalance, endingBalance
  } = summary

  const isProfit = netBalance >= 0
  const profitColor = isProfit ? '#276749' : '#c53030'
  const endColor    = endingBalance >= 0 ? '#276749' : '#c53030'

  // สร้างแถว custom items (ใช้ยอดที่คำนวณแล้วจาก summary)
  function customItemsRows(items, type) {
    if (!items.length) return ''
    return items.map(item => {
      const eff = custEffective(item, month)
      const payHint = Array.isArray(item.payDays) && item.payDays.length
        ? ` (จ่ายวันที่ ${item.payDays.join(',')})` : ''
      return `
      <tr>
        <td style="padding:5px 5px 5px 20px;color:#4a5568;font-size:12px">&nbsp;&nbsp;└ ${item.name}${payHint}</td>
        <td style="padding:5px;text-align:right;font-size:12px;color:${type === 'income' ? '#276749' : '#c53030'};font-family:monospace">
          ${type === 'income' ? '+' : '-'}${fmt(eff)} ฿
        </td>
      </tr>`
    }).join('')
  }

  // แถว entries by category
  function entryCategoryRows(catArr, type) {
    if (!catArr.length) return ''
    return catArr.map(({ cat, total }) => `
      <tr>
        <td style="padding:4px 5px 4px 20px;color:#718096;font-size:11px">&nbsp;&nbsp;└ ${cat}</td>
        <td style="padding:4px 5px;text-align:right;font-size:11px;color:${type === 'income' ? '#276749' : '#c53030'};font-family:monospace">
          ${type === 'income' ? '+' : '-'}${fmt(total)} ฿
        </td>
      </tr>`).join('')
  }

  return `
    <!-- ยอดรวม header -->
    <div style="background:linear-gradient(135deg,#1a365d,#2b6cb0);color:white;border-radius:10px;padding:16px;margin-bottom:14px">
      <div style="font-size:14px;font-weight:700;margin-bottom:8px">สรุปรายเดือน ${MONTHS_TH[month]} พ.ศ. ${BE_YEAR}</div>
      <div style="display:flex;gap:12px">
        <div style="flex:1;background:rgba(255,255,255,0.12);border-radius:8px;padding:10px">
          <div style="font-size:10px;color:#bee3f8;margin-bottom:4px">รายรับรวม</div>
          <div style="font-size:16px;font-weight:700;color:#9ae6b4">+${fmt(totalIncome)} ฿</div>
        </div>
        <div style="flex:1;background:rgba(255,255,255,0.12);border-radius:8px;padding:10px">
          <div style="font-size:10px;color:#bee3f8;margin-bottom:4px">รายจ่ายรวม</div>
          <div style="font-size:16px;font-weight:700;color:#feb2b2">-${fmt(totalExpense)} ฿</div>
        </div>
      </div>
    </div>

    <!-- ยอดคงเหลือ -->
    <div style="border:2px solid ${endingBalance >= 0 ? '#9ae6b4' : '#feb2b2'};border-radius:10px;padding:14px;margin-bottom:14px;background:${endingBalance >= 0 ? '#f0fff4' : '#fff5f5'}">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <div>
          <div style="font-size:12px;color:#4a5568;font-weight:600">ยอดเงินคงเหลือ</div>
          <div style="font-size:10px;color:#a0aec0">(เงินยกมา + รายรับ - รายจ่าย)</div>
        </div>
        <div style="font-size:22px;font-weight:700;color:${endColor}">${endingBalance >= 0 ? '+' : ''}${fmt(endingBalance)} ฿</div>
      </div>
      <div style="border-top:1px solid #e2e8f0;margin-top:10px;padding-top:10px;display:flex;justify-content:space-between;align-items:center">
        <div style="font-size:11px;color:#4a5568">กำไร / ขาดทุน เดือนนี้</div>
        <div style="font-size:13px;font-weight:700;color:${profitColor}">
          ${isProfit ? 'กำไร' : 'ขาดทุน'} ${fmt(Math.abs(netBalance))} ฿
        </div>
      </div>
    </div>

    <!-- รายละเอียด -->
    <div style="display:flex;gap:12px">

      <!-- รายรับ -->
      <div style="flex:1;background:white;border-radius:10px;border:1px solid #e2e8f0;padding:12px">
        <div style="font-size:12px;font-weight:700;color:#276749;margin-bottom:8px;padding-bottom:6px;border-bottom:2px solid #9ae6b4">
          รายรับ
        </div>
        <table style="width:100%;border-collapse:collapse">
          <tr>
            <td style="padding:5px;color:#4a5568;font-size:12px">เงินในบัญชี (ยกมา)</td>
            <td style="padding:5px;text-align:right;font-size:12px;color:#276749;font-family:monospace">+${fmt(settings.openingBalance)} ฿</td>
          </tr>
          <tr style="background:#f7fafc">
            <td style="padding:5px;color:#4a5568;font-size:12px">เงินเดือน</td>
            <td style="padding:5px;text-align:right;font-size:12px;color:#276749;font-family:monospace">+${fmt(salaryTotal)} ฿</td>
          </tr>
          ${customItemsRows(customIncomeItems, 'income')}
          ${incomeEntries.length > 0 ? `
          <tr>
            <td colspan="2" style="padding:4px 5px;color:#a0aec0;font-size:10px">รายรับจากปฏิทิน (${incomeEntries.length} รายการ)</td>
          </tr>
          ${entryCategoryRows(incomeByCategory, 'income')}` : ''}
          <tr style="border-top:2px solid #9ae6b4">
            <td style="padding:8px 5px 5px;color:#276749;font-size:12px;font-weight:700">รายรับรวม</td>
            <td style="padding:8px 5px 5px;text-align:right;font-size:13px;font-weight:700;color:#276749;font-family:monospace">+${fmt(totalIncome)} ฿</td>
          </tr>
        </table>
      </div>

      <!-- รายจ่าย -->
      <div style="flex:1;background:white;border-radius:10px;border:1px solid #e2e8f0;padding:12px">
        <div style="font-size:12px;font-weight:700;color:#c53030;margin-bottom:8px;padding-bottom:6px;border-bottom:2px solid #feb2b2">
          รายจ่าย
        </div>
        <table style="width:100%;border-collapse:collapse">
          <tr>
            <td style="padding:5px;color:#4a5568;font-size:11px">
              ค่าอาหาร จ-ส
              <span style="color:#a0aec0;font-size:10px">(เหลือ ${weekdays}วัน × ${fmt(settings.foodWeekdayRate)}฿)</span>
            </td>
            <td style="padding:5px;text-align:right;font-size:12px;color:#c53030;font-family:monospace">-${fmt(foodWeekdayTotal)} ฿</td>
          </tr>
          <tr style="background:#fff5f5">
            <td style="padding:5px;color:#4a5568;font-size:11px">
              ค่าอาหาร อา
              <span style="color:#a0aec0;font-size:10px">(เหลือ ${weekends}วัน × ${fmt(settings.foodWeekendRate)}฿)</span>
            </td>
            <td style="padding:5px;text-align:right;font-size:12px;color:#c53030;font-family:monospace">-${fmt(foodWeekendTotal)} ฿</td>
          </tr>
          <tr>
            <td style="padding:5px;color:#4a5568;font-size:12px">ค่าน้ำมัน
              <span style="color:#a0aec0;font-size:10px">(เหลือ ${fuelDays}/${getDaysInMonth(month)} วัน)</span>
            </td>
            <td style="padding:5px;text-align:right;font-size:12px;color:#c53030;font-family:monospace">-${fmt(fuelTotal)} ฿</td>
          </tr>
          <tr style="background:#fff5f5">
            <td style="padding:5px;color:#4a5568;font-size:12px">ค่า Easypass
              <span style="color:#a0aec0;font-size:10px">(เหลือ ${easyDays}/${getDaysInMonth(month)} วัน)</span>
            </td>
            <td style="padding:5px;text-align:right;font-size:12px;color:#c53030;font-family:monospace">-${fmt(easypassTotal)} ฿</td>
          </tr>
          ${customItemsRows(customExpenseItems, 'expense')}
          ${expenseEntries.length > 0 ? `
          <tr>
            <td colspan="2" style="padding:4px 5px;color:#a0aec0;font-size:10px">รายจ่ายจากปฏิทิน (${expenseEntries.filter(e=>!e.recurring).length} รายการ)</td>
          </tr>
          ${entryCategoryRows(expenseByCategory.filter(c => ![''].includes(c)), 'expense')}` : ''}
          <tr style="border-top:2px solid #feb2b2">
            <td style="padding:8px 5px 5px;color:#c53030;font-size:12px;font-weight:700">รายจ่ายรวม</td>
            <td style="padding:8px 5px 5px;text-align:right;font-size:13px;font-weight:700;color:#c53030;font-family:monospace">-${fmt(totalExpense)} ฿</td>
          </tr>
        </table>
      </div>

    </div>

    <!-- สรุปตามบริษัท -->
    ${coRows.length > 0 ? `
    <div style="margin-top:14px;background:white;border-radius:10px;border:1px solid #e2e8f0;padding:12px">
      <div style="font-size:12px;font-weight:700;color:#3730a3;margin-bottom:8px;padding-bottom:6px;border-bottom:2px solid #c7d2fe">
        สรุปตามบริษัท / ลูกค้า
      </div>
      <table style="width:100%;border-collapse:collapse">
        <tr style="font-size:10px;color:#a0aec0;font-weight:700">
          <td style="padding:3px 5px">บริษัท</td>
          <td style="padding:3px 5px;text-align:right;width:100px">รับ</td>
          <td style="padding:3px 5px;text-align:right;width:100px">จ่าย</td>
        </tr>
        ${coRows.map(([co, v]) => `
        <tr style="border-top:1px solid #f7fafc">
          <td style="padding:5px;font-size:11px;color:#4a5568">${co}</td>
          <td style="padding:5px;text-align:right;font-size:11px;color:#276749;font-family:monospace">${v.inc > 0 ? '+' + fmt(v.inc) : '–'}</td>
          <td style="padding:5px;text-align:right;font-size:11px;color:#c53030;font-family:monospace">${v.exp > 0 ? '-' + fmt(v.exp) : '–'}</td>
        </tr>`).join('')}
      </table>
    </div>` : ''}
  `
}

/**
 * สร้าง HTML ฉบับเต็ม 2 หน้า
 */
function buildFullHTML(monthData, month, recurringItems) {
  const summary = buildSummaryData(monthData, month, recurringItems)
  const calHTML  = buildCalendarHTML(monthData, month, recurringItems)
  const sumHTML  = buildSummaryHTML(summary, month)

  return `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>สรุปรายรับ-รายจ่าย TANAPAT ${MONTHS_TH[month]} ${BE_YEAR}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@300;400;600;700&display=swap" rel="stylesheet">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: 'Sarabun', sans-serif;
      font-size: 13px;
      color: #2d3748;
      background: white;
    }
    .page {
      width: 210mm;
      min-height: 297mm;
      padding: 14mm 14mm 12mm;
      background: white;
      position: relative;
    }
    .page-break {
      page-break-after: always;
    }
    .page-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 3px solid #1a365d;
      padding-bottom: 10px;
      margin-bottom: 14px;
    }
    .page-header-left h1 {
      font-size: 18px;
      font-weight: 700;
      color: #1a365d;
    }
    .page-header-left p {
      font-size: 12px;
      color: #718096;
      margin-top: 2px;
    }
    .page-header-right {
      text-align: right;
      font-size: 10px;
      color: #a0aec0;
    }
    .logo {
      font-size: 24px;
      font-weight: 900;
      color: #1a365d;
      letter-spacing: -1px;
    }
    .footer {
      position: absolute;
      bottom: 8mm;
      left: 14mm;
      right: 14mm;
      display: flex;
      justify-content: space-between;
      font-size: 9px;
      color: #a0aec0;
      border-top: 1px solid #e2e8f0;
      padding-top: 5px;
    }
    @media print {
      .page { margin: 0; }
    }
  </style>
</head>
<body>

  <!-- หน้า 1: ปฏิทิน -->
  <div class="page page-break">
    <div class="page-header">
      <div class="page-header-left">
        <h1>ปฏิทินรายรับ-รายจ่าย</h1>
        <p>${MONTHS_TH[month]} พ.ศ. ${BE_YEAR} &nbsp;|&nbsp; CE ${CE_YEAR}</p>
      </div>
      <div>
        <div class="logo">TANAPAT</div>
        <div class="page-header-right">Printing Co., Ltd.<br>สร้างอัตโนมัติ ${new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric' })}</div>
      </div>
    </div>

    ${calHTML}

    <!-- Legend -->
    <div style="margin-top:12px;display:flex;gap:16px;font-size:10px;color:#718096">
      <span><span style="display:inline-block;width:10px;height:10px;background:#9ae6b4;border-radius:50%;margin-right:4px;vertical-align:middle"></span>รายรับ</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#feb2b2;border-radius:50%;margin-right:4px;vertical-align:middle"></span>รายจ่าย</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#fff5f5;border:1px solid #fed7d7;border-radius:2px;margin-right:4px;vertical-align:middle"></span>วันอาทิตย์</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#fffaf0;border:1px solid #feebc8;border-radius:2px;margin-right:4px;vertical-align:middle"></span>วันเสาร์</span>
    </div>

    <div class="footer">
      <span>TANAPAT Auto Report — ${MONTHS_TH[month]} ${BE_YEAR}</span>
      <span>หน้า 1/2</span>
    </div>
  </div>

  <!-- หน้า 2: สรุป -->
  <div class="page">
    <div class="page-header">
      <div class="page-header-left">
        <h1>สรุปรายรับ-รายจ่าย</h1>
        <p>${MONTHS_TH[month]} พ.ศ. ${BE_YEAR} &nbsp;|&nbsp; CE ${CE_YEAR}</p>
      </div>
      <div>
        <div class="logo">TANAPAT</div>
        <div class="page-header-right">Printing Co., Ltd.<br>สร้างอัตโนมัติ ${new Date().toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric' })}</div>
      </div>
    </div>

    ${sumHTML}

    <div class="footer">
      <span>TANAPAT Auto Report — ${MONTHS_TH[month]} ${BE_YEAR}</span>
      <span>หน้า 2/2</span>
    </div>
  </div>

</body>
</html>`
}

// ─── PDF Generation ──────────────────────────────────────────────────────────

async function generatePDF(html, outputPath) {
  console.log('  กำลัง launch Puppeteer...')
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  })

  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 30000 })

    await page.pdf({
      path: outputPath,
      format: 'A4',
      printBackground: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' }
    })

    console.log(`  PDF บันทึกที่: ${outputPath}`)
  } finally {
    await browser.close()
  }
}

// ─── Email ───────────────────────────────────────────────────────────────────

async function sendEmail(pdfPath, month) {
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD
    }
  })

  const monthName = MONTHS_TH[month]
  const subject   = `สรุปรายรับ-รายจ่าย TANAPAT เดือน${monthName} พ.ศ. ${BE_YEAR}`

  const bodyText = `สวัสดีครับคุณเป้,

รายงานสรุปรายรับ-รายจ่าย TANAPAT ประจำเดือน${monthName} พ.ศ. ${BE_YEAR} ได้แนบมาพร้อมอีเมลนี้แล้วครับ

ไฟล์ PDF ประกอบด้วย:
  - หน้า 1: ปฏิทินรายรับ-รายจ่าย
  - หน้า 2: สรุปยอดรวมแยกหมวดหมู่

ส่งอัตโนมัติโดย TANAPAT Auto Report System

ขอบคุณครับ`

  const info = await transporter.sendMail({
    from:    `"TANAPAT Auto Report" <${process.env.GMAIL_USER}>`,
    to:      process.env.REPORT_TO_EMAIL,
    subject,
    text: bodyText,
    attachments: [
      {
        filename: `TANAPAT_Report_${MONTHS_TH[month]}_${BE_YEAR}.pdf`,
        path:     pdfPath,
        contentType: 'application/pdf'
      }
    ]
  })

  console.log(`  อีเมลส่งสำเร็จ → ${process.env.REPORT_TO_EMAIL}`)
  console.log(`  Message ID: ${info.messageId}`)
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n==========================================')
  console.log('  TANAPAT Auto Report — Starting...')
  console.log(`  วันที่: ${new Date().toLocaleString('th-TH')}`)
  console.log('==========================================\n')

  // ตรวจสอบ env
  const required = DRY_RUN && process.env.REPORT_FIXTURE ? [] : ['FIREBASE_EMAIL', 'FIREBASE_PASSWORD', 'FIREBASE_API_KEY', 'FIREBASE_PROJECT_ID',
                    ...(DRY_RUN ? [] : ['GMAIL_USER', 'GMAIL_APP_PASSWORD', 'REPORT_TO_EMAIL'])]
  const missing = required.filter(k => !process.env[k])
  if (missing.length) {
    throw new Error(`ขาด environment variables: ${missing.join(', ')}\nรัน node setup.js ก่อนครับ`)
  }

  // เดือนที่รายงาน (0-indexed) — ปี (CE_YEAR/BE_YEAR) ตั้งไว้ตามเดือนนี้แล้วด้านบน
  const month = REPORT_MONTH
  console.log(`[1/5] เดือนที่รายงาน: ${MONTHS_TH[month]} พ.ศ. ${BE_YEAR} (index ${month})${DRY_RUN ? '  [DRY-RUN: ไม่ส่งอีเมล/ไม่เขียนไฟล์]' : ''}`)

  // 1. Login Firebase
  console.log('[2/5] กำลัง Login Firebase...')
  const fixture = (DRY_RUN && process.env.REPORT_FIXTURE) ? JSON.parse(fs.readFileSync(process.env.REPORT_FIXTURE, 'utf8')) : null
  const { idToken, uid } = fixture
    ? { idToken: null, uid: 'FIXTURE' }
    : await firebaseLogin(
        process.env.FIREBASE_EMAIL,
        process.env.FIREBASE_PASSWORD,
        process.env.FIREBASE_API_KEY
      )
  console.log(`  UID: ${uid}`)

  // 2. อ่าน Firestore
  console.log('[3/5] กำลังอ่านข้อมูลจาก Firestore...')
  let docData
  const docId = budgetDocId(uid, BE_YEAR)
  console.log(`  อ่าน doc: budgets/${docId === uid ? '{uid}' : '{uid}_' + BE_YEAR} (ปี พ.ศ. ${BE_YEAR})`)
  try {
    if (fixture) {
      if (!fixture[docId]) throw new Error(`Document budgets/${docId} ไม่พบใน fixture`)
      docData = fixture[docId]
    } else {
      docData = await firestoreGet(
        process.env.FIREBASE_PROJECT_ID,
        'budgets',
        docId,
        idToken
      )
    }
  } catch (err) {
    // ไม่มีสิทธิ์อ่าน (Security Rules ยังไม่เปิดให้ doc ของปีนี้) → หยุด ไม่ส่งรายงานเปล่าไปหลอกว่าไม่มีข้อมูล
    if (err.status === 403) throw new Error(`${err.message}\n  → Firestore Security Rules ยังไม่อนุญาต budgets/{uid}_${BE_YEAR} (ดูโน้ตงาน Dale 2026-12-02-budget-year-2570)`)
    // ถ้าไม่มีข้อมูลใน Firestore ให้ใช้ข้อมูลว่าง
    console.warn(`  คำเตือน: ${err.message}`)
    console.warn('  จะสร้าง PDF ด้วยข้อมูลว่าง (ทดสอบ layout)')
    docData = {}
  }

  // แปลง data field → monthData
  // รองรับทั้ง: { data: { months: {...} } } และ { data: "json-string" }
  let appState = null
  if (docData.data) {
    if (typeof docData.data === 'string') {
      try { appState = JSON.parse(docData.data) } catch {}
    } else if (typeof docData.data === 'object') {
      appState = docData.data
    }
  }

  const monthData      = appState?.months?.[month] || appState?.months?.[String(month)] || {}
  const recurringItems = Array.isArray(appState?.recurring) ? appState.recurring : []
  console.log(`  ข้อมูลเดือน ${MONTHS_TH[month]}: ${Object.keys(monthData?.days || {}).length} วันที่มีรายการ`)
  console.log(`  รายการประจำ: ${recurringItems.length} รายการ`)

  // 3. Generate PDF
  console.log('[4/5] กำลังสร้าง PDF...')
  const html = buildFullHTML(monthData, month, recurringItems)

  if (DRY_RUN) {
    const sum = buildSummaryData(monthData, month, recurringItems)
    console.log(`  [dry-run] HTML ${html.length} bytes · มี "พ.ศ. ${BE_YEAR}": ${html.includes(`พ.ศ. ${BE_YEAR}`)} · รับ ${fmt(sum.totalIncome)} จ่าย ${fmt(sum.totalExpense)} คงเหลือ ${fmt(sum.endingBalance)}`)
    console.log(`  [dry-run] ไฟล์ PDF จะชื่อ TANAPAT_Report_${MONTHS_TH[month]}_${BE_YEAR}.pdf · ไม่ส่งอีเมล`)
    return
  }

  // บันทึก HTML ชั่วคราว (debug)
  const debugHtmlPath = path.join(__dirname, `debug_report_${month + 1}.html`)
  fs.writeFileSync(debugHtmlPath, html, 'utf8')
  console.log(`  HTML บันทึกที่: ${debugHtmlPath} (สำหรับ debug)`)

  const pdfFilename = `TANAPAT_Report_${MONTHS_TH[month]}_${BE_YEAR}.pdf`
  const pdfPath = path.join(__dirname, pdfFilename)
  await generatePDF(html, pdfPath)

  // 4. ส่งอีเมล
  console.log('[5/5] กำลังส่งอีเมล...')
  await sendEmail(pdfPath, month)

  console.log('\n==========================================')
  console.log('  เสร็จสมบูรณ์!')
  console.log(`  PDF: ${pdfFilename}`)
  console.log(`  ส่งถึง: ${process.env.REPORT_TO_EMAIL}`)
  console.log('==========================================\n')
}

main().catch(err => {
  console.error('\n[ERROR]', err.message)
  if (process.env.DEBUG) console.error(err.stack)
  process.exit(1)
})
