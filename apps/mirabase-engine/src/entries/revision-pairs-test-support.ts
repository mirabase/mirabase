/**
 * Pairs of documents with nearly equal text, for the decision "is the older one an earlier version of the newer one".
 * All text is invented. `truth` says what the pair is, `hidden` what the engine should do with the older document when
 * nothing but the texts and names is known (no `external_id`, no `canonical_url`):
 *
 * - a `twin` is another document made from the same template: hiding it loses facts;
 * - a `copy` is the same document stored twice, a `revision` the same document edited. Some of them stay visible,
 *   because nothing shows that they are not twins; retrieval then groups equal passages.
 */
export type PairDocument = { readonly path?: string; readonly title: string; readonly content: string }
export type RevisionPair = {
  readonly name: string
  readonly truth: "twin" | "copy" | "revision" | "translation"
  readonly hidden: boolean
  readonly older: PairDocument
  readonly newer: PairDocument
}

const file = (path: string, content: string): PairDocument => ({ path, title: path.split("/").at(-1) ?? "", content })
const note = (title: string, content: string): PairDocument => ({ title, content })

const reportEn = (period: string, sales: string, customer = "Bluebay Stores"): string => `# Monthly report of ${customer}

Period: ${period}

This report is written by the operations team for the monthly management meeting. During the period all teams worked to the yearly plan. Production, delivery and payments were steady, and there were no serious safety incidents.

## Main figures

Revenue of the month was ${sales} dollars. The finance team checked the figure. It uses the same definition as the last report and leaves out work that was not invoiced yet.

## Next steps

All teams continue with the plan and watch open contracts, unpaid invoices and machine repairs. Each team reports its progress in the weekly meeting. Requests to other teams are sent in writing three working days ahead.
`

const reportZh = (period: string, sales: string, company = "蓝湾百货有限公司"): string => `# ${company}经营月报

报告期：${period}

本报告由运营部编制，供公司月度经营会议使用。报告期内各部门按照年度计划推进工作，生产、交付和回款总体平稳，没有发生重大安全事故。

## 主要数字

本月营业收入为 ${sales} 元。该数字已经由财务部复核，口径与上一期一致，不含尚未开票的部分。

## 后续安排

各部门继续按照既定计划开展工作，重点跟进在途合同、应收账款和设备检修三件事，每周在例会上汇报一次进展。需要其他部门配合的事项，请提前书面提出，由运营部统一协调，并记录在会议纪要里，便于以后查阅和核对。各部门负责人对本部门填报的内容负责，填报时请使用统一的表格，不要改动栏目的名称和顺序。遇到口径不清楚的地方，先向财务部询问，再填写。
`

const contract = (customer: string): string => `# Service agreement

This agreement is made between Harbour Cleaning and ${customer}. Harbour Cleaning cleans the offices of the customer on every working day after closing time. The customer gives access to the building and names one contact person.

The customer pays the monthly fee within the agreed time after receiving the invoice. Either side may end the agreement in writing at the end of a calendar month. Damage is reported on the day it is found. The law of the place of the customer applies to this agreement.
`

const nda = (party: string): string => `保密协议

甲方与${party}就双方合作过程中披露的商业信息达成如下约定。接收方应当对所获得的信息严格保密，未经披露方书面同意，不得向任何第三方提供，也不得用于合作以外的目的。接收方只能将信息提供给确有需要的员工，并应当要求这些员工遵守同样的保密义务。

合作结束以后，接收方应当按照披露方的要求退还或者销毁全部资料及其复制件，并以书面形式确认。一方违反本协议给对方造成损失的，应当赔偿对方因此受到的实际损失。因本协议发生的争议，双方首先协商解决；协商不成的，提交披露方所在地有管辖权的人民法院处理。本协议自双方签字盖章之日起生效，一式两份，双方各执一份，具有同等法律效力。保密义务在合作结束以后继续有效，直到有关信息依法进入公开领域为止。
`

const handbook = `# Onboarding handbook

New colleagues get their laptop and their badge at the front desk. A buddy from the same team shows them the office and answers questions during the first weeks. Accounts are opened by the support team after the manager has asked for them.

Everybody reads the safety rules before working in the workshop. Meetings are held in the morning so that colleagues in other places can join. Holidays are entered in the calendar of the team and approved by the manager. Expenses are handed in with a receipt before the end of the month.
`

const handbookZh = `# 新员工手册

新同事到岗当天在前台领取电脑和门禁卡，并由所在团队安排一位同事带领熟悉办公环境。账号由支持团队在主管提出申请以后开通，开通以后请立即修改初始口令，不要把口令告诉其他人。

进入车间工作以前，每个人都要阅读安全规定并签字确认。会议一般安排在上午，方便其他地方的同事参加。休假请登记在团队日历中，由主管批准。报销应当附上票据，在当月结束以前交给财务部门。遇到不清楚的事情，先问带领自己的同事，再问主管。离开办公室以前请关闭电脑和电灯，锁好文件柜。来访客人应当在前台登记，由接待的同事全程陪同，不得单独进入车间和机房。手册的内容如有调整，由人事部门在公告栏通知，旧的内容同时停止使用，请大家留意最新的通知。如对手册有意见或者建议，可以随时告诉人事部门，也可以在例会上直接提出来讨论。
`

const priceTable = (region: string, rows: readonly (readonly [string, string])[]): string => `# Price list ${region}

The prices below are valid for resellers. They include packaging and leave out transport and taxes. Orders are confirmed in writing by the sales office. Goods that arrive damaged are replaced when the damage is reported with a picture on the day of delivery.

| Article | Price |
| --- | --- |
${rows.map(([article, price]) => `| ${article} | ${price} |`).join("\n")}

Questions about this list are answered by the sales office. The list replaces no contract, and written offers go before the prices named here.
`

const storage = (content: string): string => `# Storage card

The tank in the yard holds ${content} in water. It stays closed, and the lid is locked after every use. Only trained colleagues fill it or empty it, and always two of them. They wear gloves and glasses. Spilled liquid is taken up with sand and never washed into the drain. The card hangs next to the tank and is renewed when it can no longer be read.
`

const visit = (customer: string, findings: string): string => `# Visit form

## Customer
${customer}
## Findings
${findings}
## How to use this form

One form is used for each visit. It is filled in on the same day and handed to the office. What is not known stays empty, and the office asks for it later. Pictures are kept with the form. The customer gets a copy when they ask for it. Forms are kept until the next visit has taken place, and then the office decides which of them are still needed.
`

const status = (site: string, state: string): string => `# Site status

site: ${site}
state: ${state}

The caretaker walks through the building every morning and writes down what is broken. Repairs that cannot wait are ordered on the same day. Everything else is collected and discussed with the owner at the end of the week. The caretaker keeps the keys, the plans and the list of the companies that may enter the building.
`

const GOODS = [["Desk", "310"], ["Chair", "120"], ["Lamp", "45"], ["Shelf", "95"]] as const
const replaced = (text: string, from: string, to: string): string => {
  if (!text.includes(from)) throw new Error(`the text does not contain ${JSON.stringify(from)}`)
  return text.replace(from, to)
}

export const REVISION_PAIRS: readonly RevisionPair[] = [
  // Another document from the same template.
  { name: "monthly reports, period and amount differ", truth: "twin", hidden: false,
    older: file("/reports/2026-09/report.md", reportEn("September 2026", "610,284")), newer: file("/reports/2026-10/report.md", reportEn("October 2026", "733,915")) },
  { name: "monthly reports in one folder, uploaded under one name", truth: "twin", hidden: false,
    older: file("/inbox/report.md", reportEn("September 2026", "610,284")), newer: file("/inbox/report (1).md", reportEn("October 2026", "733,915")) },
  { name: "monthly reports as notes with one title, only the month differs", truth: "twin", hidden: false,
    older: note("Monthly report", reportEn("September", "610,284")), newer: note("Monthly report", reportEn("October", "610,284")) },
  { name: "Chinese monthly reports, period and amount differ", truth: "twin", hidden: false,
    older: file("/reports/2026-01/经营月报.md", reportZh("2026-01", "610,284")), newer: file("/reports/2026-02/经营月报.md", reportZh("2026-02", "733,915")) },
  { name: "Chinese monthly reports with the month in Chinese numerals", truth: "twin", hidden: false,
    older: note("经营月报", reportZh("二〇二六年九月", "六十一万")), newer: note("经营月报", reportZh("二〇二六年十月", "六十一万")) },
  { name: "reports of two customers", truth: "twin", hidden: false,
    older: note("Monthly report", reportEn("September 2026", "610,284", "Bluebay Stores")), newer: note("Monthly report", reportEn("September 2026", "610,284", "Redhill Stores")) },
  { name: "Chinese reports of two companies", truth: "twin", hidden: false,
    older: note("经营月报", reportZh("2026-01", "610,284")), newer: note("经营月报", reportZh("2026-01", "610,284", "海天百货有限公司")) },
  { name: "contracts with two customers", truth: "twin", hidden: false,
    older: file("/contracts/agreement.md", contract("Northwind Books")), newer: file("/contracts/agreement (1).md", contract("Tailspin Toys")) },
  { name: "Chinese confidentiality agreements with two parties", truth: "twin", hidden: false,
    older: note("保密协议", nda("青禾科技")), newer: note("保密协议", nda("远山物流")) },
  { name: "one agreement text in the folders of two customers", truth: "twin", hidden: false,
    older: file("/customers/acme/terms.md", contract("the customer")), newer: file("/customers/globex/terms.md", contract("the customer")) },
  { name: "price tables, one price differs", truth: "twin", hidden: false,
    older: note("Price list", priceTable("for resellers", GOODS)), newer: note("Price list", priceTable("for resellers", [...GOODS.slice(0, 3), ["Shelf", "99"]])) },
  { name: "price tables of two regions, prices equal", truth: "twin", hidden: false,
    older: note("Price list", priceTable("north", GOODS)), newer: note("Price list", priceTable("south", GOODS)) },
  { name: "status sheets with values in lower case", truth: "twin", hidden: false,
    older: file("/sites/status-v1.md", status("harbour", "open")), newer: file("/sites/status-v2.md", status("station", "closed")) },
  { name: "a form and the form filled in", truth: "twin", hidden: false,
    older: note("Site status", status("", "")), newer: note("Site status", status("Harbour 7", "open")) },
  { name: "a form with headings and the form filled in", truth: "twin", hidden: false,
    older: file("/forms/visit.md", visit("", "")), newer: file("/forms/visit (1).md", visit("Bluebay Stores", "The door is loose.")) },
  { name: "names that differ in one letter", truth: "twin", hidden: false,
    older: note("Storage card", storage("sodium nitrite")), newer: note("Storage card", storage("sodium nitrate")) },
  { name: "terms that differ in who pays", truth: "twin", hidden: false,
    older: note("Service agreement", `${contract("the customer")}\nWe pay the transport.\n`), newer: note("Service agreement", `${contract("the customer")}\nYou pay the transport.\n`) },
  { name: "rules that differ in one negation", truth: "twin", hidden: false,
    older: note("Onboarding handbook", handbook), newer: note("Onboarding handbook", replaced(handbook, "Meetings are held", "Meetings are not held")) },
  // The same document stored twice.
  { name: "exact copy in one folder", truth: "copy", hidden: true,
    older: file("/docs/handbook.md", handbook), newer: file("/docs/handbook (1).md", handbook) },
  { name: "exact copy as a note", truth: "copy", hidden: true,
    older: note("Onboarding handbook", handbook), newer: note("Onboarding handbook", handbook) },
  { name: "Chinese exact copy in one folder", truth: "copy", hidden: true,
    older: file("/docs/新员工手册.md", handbookZh), newer: file("/docs/新员工手册 副本.md", handbookZh) },
  { name: "copy with other spacing and markup", truth: "copy", hidden: true,
    older: note("Onboarding handbook", handbook), newer: note("Onboarding handbook", handbook.replaceAll("\n\n", "\n\n\n").replace("# Onboarding", "**Onboarding").replace("handbook\n", "handbook**\n")) },
  { name: "copy of a table", truth: "copy", hidden: true,
    older: note("Price list", priceTable("north", GOODS)), newer: note("Price list", priceTable("north", GOODS)) },
  { name: "exact copy in another folder", truth: "copy", hidden: false,
    older: file("/docs/handbook.md", handbook), newer: file("/archive/handbook.md", handbook) },
  // The same document, edited.
  { name: "a sentence added", truth: "revision", hidden: true,
    older: note("Onboarding handbook", handbook), newer: note("Onboarding handbook", `${handbook}\nVisitors sign the guest book at the front desk.\n`) },
  { name: "a Chinese paragraph added", truth: "revision", hidden: true,
    older: file("/docs/新员工手册.md", handbookZh), newer: file("/docs/新员工手册 v2.md", `${handbookZh}\n班车每天早晚各发一次，时间以公告为准。\n`) },
  { name: "a spelling mistake corrected", truth: "revision", hidden: false,
    older: note("Onboarding handbook", replaced(handbook, "calendar", "calender")), newer: note("Onboarding handbook", handbook) },
  { name: "a row added to a table", truth: "revision", hidden: true,
    older: note("Price list", priceTable("north", GOODS)), newer: note("Price list", priceTable("north", [...GOODS, ["Stool", "60"]])) },
  { name: "a spelling mistake corrected in a file named as the next version", truth: "revision", hidden: true,
    older: file("/docs/handbook-v1.md", replaced(handbook, "calendar", "calender")), newer: file("/docs/handbook-v2.md", handbook) },
  { name: "wording changed in a file named as the next version", truth: "revision", hidden: true,
    older: file("/docs/handbook-v1.md", handbook), newer: file("/docs/handbook-v2.md", replaced(handbook, "shows them the office and answers questions", "walks them around the office and takes questions")) },
  { name: "draft and final with small edits", truth: "revision", hidden: true,
    older: file("/docs/handbook draft.md", handbook), newer: file("/docs/handbook final.md", replaced(handbook, "with a receipt before", "together with a receipt before")) },
  { name: "wording changed, nothing names a version", truth: "revision", hidden: false,
    older: note("Onboarding handbook", handbook), newer: note("Onboarding handbook", replaced(handbook, "shows them the office", "walks them around the building")) },
  { name: "wording changed in Chinese", truth: "revision", hidden: false,
    older: file("/docs/新员工手册 v1.md", handbookZh), newer: file("/docs/新员工手册 v2.md", replaced(handbookZh, "方便其他地方的同事参加", "以便外地同事一起参加")) },
  { name: "a figure corrected in the next version", truth: "revision", hidden: false,
    older: file("/reports/report-v1.md", reportEn("September 2026", "610,284")), newer: file("/reports/report-v2.md", reportEn("September 2026", "612,284")) },
  // The same content in another language is another text: people search it in their own language.
  { name: "handbook in English and Chinese", truth: "translation", hidden: false,
    older: note("Onboarding handbook", handbook), newer: note("新员工手册", handbookZh) },
  { name: "report in English and Chinese", truth: "translation", hidden: false,
    older: file("/reports/report.en.md", reportEn("September 2026", "610,284")), newer: file("/reports/report.zh.md", reportZh("2026-09", "610,284")) },
]
