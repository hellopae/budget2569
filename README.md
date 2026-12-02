# บัญชีรายรับ-รายจ่าย 2569

โปรแกรมบันทึกรายรับ-รายจ่าย ปี พ.ศ. 2569 (ธุรกิจ — แยกตามบริษัท/ลูกค้า)

## Features
- **เลือกปีได้** (พ.ศ. 2569 / 2570) — เปิดมาเลือกปีตามวันที่จริงอัตโนมัติ · ข้อมูลแยกต่อปี · เพิ่มปีถัดไปโดยเติมเลขใน `YEARS_BE` ของ `index.html`
- ปฏิทินรายเดือน 12 เดือน — แต่ละรายการแสดง **ชื่อบริษัท + ยอด** สีเขียว(รับ)/แดง(จ่าย)
- รายชื่อบริษัท/ลูกค้าให้เลือก (quick-pick) + จัดการรายชื่อในหน้าตั้งค่า
- สรุปรายเดือน: รายรับ/รายจ่าย, **สรุปตามบริษัท**, เงินยกมา, วงเงิน OD, กำไรสุทธิ
- พิมพ์/บันทึก PDF (ปฏิทิน / สรุป / ทั้งหมด)
- **Cloud sync ผ่าน Firebase** — login ด้วยอีเมล แล้วข้อมูล sync ทุกเครื่อง (คอม/มือถือ)
- ทำงาน offline ได้ (เก็บใน LocalStorage) และ sync ขึ้น cloud อัตโนมัติเมื่อ login

## ใช้งาน
เปิดผ่าน [GitHub Pages](https://hellopae.github.io/budget2569/)

## ตั้งค่า Cloud (Firebase)
- ค่า config อยู่ในตัวแปร `firebaseConfig` ใน `index.html`
- ต้องเปิด Authentication (Email/Password) + Firestore + วาง Security Rules ในโปรเจกต์ Firebase
- โดเมนที่ deploy (เช่น `hellopae.github.io`) ต้องเพิ่มใน Firebase → Authentication → Settings → Authorized domains

## ข้อมูลแยกต่อปี
| ปี | localStorage | Firestore |
|---|---|---|
| 2569 | `budget-2569-v4` | `budgets/{uid}` (path เดิม) |
| 2570+ | `budget-{พ.ศ.}-v4` | `budgets/{uid}_{พ.ศ.}` |

- เปิดปีใหม่ครั้งแรก → ยกรายชื่อบริษัท + รายการประจำ + เงินยกมา (ยอดคงเหลือปลาย ธ.ค. ปีก่อน) มาให้ · เงินยกมาตามยอดปีก่อนอัตโนมัติจนกว่าจะแก้เอง
- **Firestore Security Rules ต้องอนุญาต doc `budgets/{uid}_{ปี}` ด้วย** เช่น
  ```
  match /budgets/{docId} {
    allow read, write: if request.auth != null
      && (docId == request.auth.uid || docId.matches(request.auth.uid + '_[0-9]{4}'));
  }
  ```
- `auto-report/report.js` หาปีจากเดือนที่รายงานเอง · ทดสอบ: `node report.js --dry-run [--month YYYY-MM]` (จำลองวันที่ด้วย `REPORT_NOW=YYYY-MM-DD`)
