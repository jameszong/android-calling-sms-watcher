/**
 * D14 端到端夹具：只读核验（不写库、不调 API）。
 * 覆盖前端实际消费的两个读路径：court:listPhones 与 case:timelineV2(objectType=court_phone)。
 */
import fs from 'node:fs';
import path from 'node:path';
import { listCourtPhones } from '../src/db/courtPhoneService';
import { setTestDbPath } from '../src/db/connection';
import { getCaseTimelineV2 } from '../src/db/caseDomain';

const dbPath = path.join(process.env.APPDATA as string, 'Android Phone Monitor', 'android_monitor.db');
setTestDbPath(dbPath); // listCourtPhones 与 IPC 同口径（openDb() 无参）

const COURT_ID = 2809;
const CASE_ID = 37;

const phones = listCourtPhones(COURT_ID);
const filtered = getCaseTimelineV2({ caseId: CASE_ID, objectType: 'court_phone' });
const all = getCaseTimelineV2({ caseId: CASE_ID });

const pdfPath = path.resolve('scratch/test-d14-acceptance.pdf');
console.log(
  JSON.stringify(
    {
      courtListPhones: phones,
      timelineFilteredIsArray: Array.isArray(filtered),
      timelineFiltered: filtered,
      timelineAllKinds: Array.isArray(all) ? all.map((e: { kind: string }) => e.kind) : all,
      pdfStillInScratch: fs.existsSync(pdfPath),
      pdfSize: fs.existsSync(pdfPath) ? fs.statSync(pdfPath).size : null,
    },
    null,
    2,
  ),
);
