import type { Item } from "./types.js";
import {
  check, decimal, epoch, iso, itemId, parseAmount, scale, validate,
  type Statement, type StatementBalance, type StatementLoss, type StatementOptions,
} from "./statement.js";
import {
  child, children, emit, leaf, optional, parseXml, placements, required, tag, text, trackFields, type Element,
} from "./statement-xml.js";

export { StatementError, type StatementBalance, type StatementErrorCode, type StatementLoss, type StatementOptions } from "./statement.js";

export type Camt053Statement = Statement & {
  statementId: string;
  accountId: string;
  accountScheme: "IBAN" | "Othr";
  openingBalance: StatementBalance;
  closingBalance: StatementBalance;
  additionalBalances: readonly (StatementBalance & { code: string })[];
};

const keys = [
  "bookingDateMs", "valueDateMs", "entryRef", "acctSvcrRef", "transactionRef", "endToEndId",
  "debtor", "creditor", "reversal", "domain", "family", "subFamily", "bankCode", "issuer",
];
const datePattern = /^(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d:\d\d)(?:\.(\d{1,3})0*)?)?(?:Z|([+-])(\d\d):(\d\d))?$/;
const statementFields = new Set([
  "Id", "StmtPgntn", "ElctrncSeqNb", "RptgSeq", "LglSeqNb", "CreDtTm", "FrToDt", "CpyDplctInd", "RptgSrc",
  "Acct", "RltdAcct", "Intrst", "Bal", "TxsSummry", "Ntry", "AddtlStmtInf",
]);
const entryFields = new Set([
  "NtryRef", "Amt", "CdtDbtInd", "RvslInd", "Sts", "BookgDt", "ValDt", "AcctSvcrRef", "Avlbty", "BkTxCd",
  "ComssnWvrInd", "AddtlInfInd", "AmtDtls", "Chrgs", "TechInptChanl", "Intrst", "CardTx", "NtryDtls", "AddtlNtryInf",
]);

function timestamp(value: string, dateOnly = false, end = false) {
  const parts = datePattern.exec(value);
  check(parts && Boolean(parts[2]) !== dateOnly, "ISO date", "InvalidDate");
  const [, date, time, ms, sign, hour, minute] = parts;
  check(!minute || Number(minute) < 60, "offset", "InvalidDate");
  const offset = Number(hour ?? 0) * 60 + Number(minute ?? 0);
  return epoch(date!, time ?? (end ? "23:59:59" : "00:00:00"), ms ?? (end ? "999" : "000"), sign === "-" ? -offset : offset);
}

function dateChoice(element: Element, end = false, read = leaf) {
  const choice = element.children[0];
  check(element.children.length === 1 && choice && (choice.name === "Dt" || choice.name === "DtTm"), element.name);
  return timestamp(read(choice), choice.name === "Dt", end && choice.name === "Dt");
}

function amount(amt: Element, direction: string, currency: string, exponent: number) {
  check(amt.currency === currency, "Amt", "InvalidCurrency");
  return parseAmount(leaf(amt), exponent, direction);
}

function reference(meta: Readonly<Record<string, string>>) {
  return [meta.acctSvcrRef, meta.transactionRef, meta.endToEndId, meta.entryRef]
    .find(value => value && value !== "NOTPROVIDED");
}

function entry(row: Element, id: string, currency: string, exponent: number, index: number, losses: StatementLoss[]): Item {
  check(row.children.every(element => entryFields.has(element.name)), "Ntry", "Unsupported");
  const read = trackFields();
  const status = read.required(row, "Sts");
  check(status.children.length <= 1, "Sts");
  check((status.children.length ? read.text(status, "Cd") : leaf(status)) === "BOOK", "Sts", "Unsupported");
  const direction = read.text(row, "CdtDbtInd");
  const amountMinor = amount(read.required(row, "Amt"), direction, currency, exponent);
  const booking = read.child(row, "BookgDt");
  const value = read.child(row, "ValDt");
  const details = read.child(row, "NtryDtls");
  check(!details || details.children.every(item => item.name === "TxDtls"), "NtryDtls", "Unsupported");
  const tx = read.child(details, "TxDtls");
  const detailAmount = read.child(tx, "Amt");
  check((read.optional(tx, "CdtDbtInd") ?? direction) === direction &&
    (!detailAmount || amount(detailAmount, direction, currency, exponent) === amountMinor), "TxDtls amount", "Unsupported");
  const refs = read.child(tx, "Refs");
  const parties = read.child(tx, "RltdPties");
  const party = (name: string) => {
    const element = read.child(parties, name);
    return read.optional(read.child(element, "Pty") ?? element, "Nm");
  };
  const code = read.child(row, "BkTxCd");
  const domain = read.child(code, "Domn");
  const family = read.child(domain, "Fmly");
  const proprietary = read.child(code, "Prtry");
  const metadata: Record<string, string> = {};
  const fields = {
    bookingDateMs: booking && dateChoice(booking, false, read.leaf),
    valueDateMs: value && dateChoice(value, false, read.leaf),
    entryRef: read.optional(row, "NtryRef"),
    acctSvcrRef: read.optional(row, "AcctSvcrRef"),
    transactionRef: read.optional(refs, "AcctSvcrRef"),
    endToEndId: read.optional(refs, "EndToEndId"),
    debtor: party("Dbtr"),
    creditor: party("Cdtr"),
    reversal: read.optional(row, "RvslInd"),
    domain: domain && read.text(domain, "Cd"),
    family: domain && read.text(family, "Cd"),
    subFamily: domain && read.text(family, "SubFmlyCd"),
    bankCode: proprietary && read.text(proprietary, "Cd"),
    issuer: read.optional(proprietary, "Issr"),
  };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) metadata[key] = value;
  const dateMs = metadata.bookingDateMs ?? metadata.valueDateMs;
  check(dateMs, "BookgDt/ValDt", "InvalidDate");
  const ref = reference(metadata);
  const counterparty = amountMinor.startsWith("-") ? metadata.creditor : metadata.debtor;
  const remittance = read.child(tx, "RmtInf");
  check(!remittance || remittance.children.every(item => item.name === "Ustrd"), "RmtInf", "Unsupported");
  const memo = remittance?.children.map(read.leaf).join("\n");
  read.report(row, `Ntry[${index + 1}]`, losses);
  return {
    id, side: "left", dateMs, currency, amountMinor, metadata,
    ...(ref && { ref }), ...(counterparty && { counterparty }), ...(memo && { memo }),
  };
}

function verify(statement: Camt053Statement) {
  validate(statement, keys);
  const { openingBalance, closingBalance, additionalBalances, period, accountScheme, accountId } = statement;
  check(openingBalance?.amountMinor === period.statementStartMinor &&
    closingBalance?.amountMinor === period.statementEndMinor, "period");
  check(iso(openingBalance.dateMs) <= iso(closingBalance.dateMs), "balance date", "InvalidDate");
  check(Array.isArray(additionalBalances) && additionalBalances.length <= 64, "balances", "LimitExceeded");
  for (const balance of additionalBalances) {
    check(typeof balance?.code === "string" && /^[A-Z0-9]{1,4}$/.test(balance.code) &&
      balance.code !== "OPBD" && balance.code !== "CLBD", "balance code");
  }
  check(accountScheme === "Othr" || accountScheme === "IBAN" && typeof accountId === "string" &&
    /^[A-Z]{2}\d{2}[A-Za-z0-9]{1,30}$/.test(accountId), "account");
  for (const item of statement.items) {
    const meta = item.metadata;
    check(meta && (meta.bookingDateMs ?? meta.valueDateMs) === item.dateMs, "BookgDt/ValDt");
    check(reference(meta) === item.ref, "reference");
    check(item.counterparty === (item.amountMinor.startsWith("-") ? meta.creditor : meta.debtor), "party");
    check(!meta.reversal || /^(true|false|0|1)$/.test(meta.reversal), "RvslInd");
  }
}

export function importCamt053(input: string, options: StatementOptions = {}): Camt053Statement {
  const root = parseXml(input);
  check(root.name === "Document" || root.name === "BkToCstmrStmt", "Document");
  const message = root.name === "Document" ? required(root, "BkToCstmrStmt") : root;
  const stmt = required(message, "Stmt");
  check(stmt.children.every(element => statementFields.has(element.name)), "Stmt", "Unsupported");
  for (const page of [child(child(message, "GrpHdr"), "MsgPgntn"), child(stmt, "StmtPgntn")]) {
    if (page) check(/^0*1$/.test(text(page, "PgNb")) && /^(true|1)$/.test(text(page, "LastPgInd")), "pagination", "Unsupported");
  }
  const statementId = text(stmt, "Id");
  const account = required(stmt, "Acct");
  const identity = required(account, "Id");
  const iban = optional(identity, "IBAN");
  check(identity.children.length === 1, "account");
  const accountId = iban ?? text(child(identity, "Othr"), "Id");
  const balances = children(stmt, "Bal");
  const rows = children(stmt, "Ntry");
  check(balances.length <= 66 && rows.length <= 16384, "statement", "LimitExceeded");
  placements(root, { Stmt: 1, BkToCstmrStmt: 1, Ntry: rows.length, Bal: balances.length });
  const currency = optional(account, "Ccy") ?? required(balances[0], "Amt").currency;
  check(currency, "Ccy", "InvalidCurrency");
  const exponent = scale(currency, options);
  const range = child(stmt, "FrToDt");
  let openingBalance: StatementBalance | undefined;
  let closingBalance: StatementBalance | undefined;
  let cutoff: string | undefined;
  const additionalBalances = [];
  for (const balance of balances) {
    const code = text(child(child(balance, "Tp"), "CdOrPrtry"), "Cd");
    const date = required(balance, "Dt");
    const result = { amountMinor: amount(required(balance, "Amt"), text(balance, "CdtDbtInd"), currency, exponent),
      dateMs: dateChoice(date) };
    if (code === "OPBD") {
      check(!openingBalance, code);
      openingBalance = result;
    } else if (code === "CLBD") {
      check(!closingBalance, code);
      closingBalance = result;
      cutoff = dateChoice(date, true);
    } else additionalBalances.push({ code, ...result });
  }
  check(openingBalance && closingBalance && cutoff, "OPBD/CLBD");
  const startMs = range ? timestamp(text(range, "FrDtTm")) : openingBalance.dateMs;
  const endMs = range ? timestamp(text(range, "ToDtTm")) : cutoff;
  const losses: StatementLoss[] = [];
  const items = rows.map((row, index) =>
    entry(row, itemId("camt", accountId, statementId, String(index)), currency, exponent, index, losses));
  const statement: Camt053Statement = {
    accountId, accountScheme: iban ? "IBAN" : "Othr", statementId, items, currency, exponent, startMs, endMs,
    openingBalance, closingBalance, additionalBalances,
    period: { currency, cutoffMs: endMs, statementStartMinor: openingBalance.amountMinor,
      statementEndMinor: closingBalance.amountMinor },
    ...(losses.length > 0 && { losses }),
  };
  verify(statement);
  return statement;
}

function transactionDetails(item: Item, meta: Readonly<Record<string, string>>) {
  const refs = (meta.transactionRef ? tag("AcctSvcrRef", meta.transactionRef, 35) : "") +
    (meta.endToEndId ? tag("EndToEndId", meta.endToEndId, 35) : "");
  const parties = (meta.debtor ? `<Dbtr><Pty>${tag("Nm", meta.debtor, 140)}</Pty></Dbtr>` : "") +
    (meta.creditor ? `<Cdtr><Pty>${tag("Nm", meta.creditor, 140)}</Pty></Cdtr>` : "");
  const details = (refs ? `<Refs>${refs}</Refs>` : "") +
    (parties ? `<RltdPties>${parties}</RltdPties>` : "") +
    (item.memo ? `<RmtInf>${item.memo.split("\n").map(line => tag("Ustrd", line, 140)).join("")}</RmtInf>` : "");
  return details ? `<NtryDtls><TxDtls>${details}</TxDtls></NtryDtls>` : "";
}

function bankCode(meta: Readonly<Record<string, string>>) {
  check(!!meta.domain === !!meta.family && !!meta.domain === !!meta.subFamily && (!meta.issuer || meta.bankCode), "BkTxCd");
  const domain = meta.domain ? `<Domn>${tag("Cd", meta.domain, 4)}<Fmly>${tag("Cd", meta.family!, 4)}` +
    `${tag("SubFmlyCd", meta.subFamily!, 4)}</Fmly></Domn>` : "";
  const proprietary = meta.bankCode ? `<Prtry>${tag("Cd", meta.bankCode, 35)}` +
    (meta.issuer ? tag("Issr", meta.issuer, 35) : "") + "</Prtry>" : "";
  return `<BkTxCd>${domain}${proprietary}</BkTxCd>`;
}

export function exportCamt053(statement: Camt053Statement): string {
  verify(statement);
  const { accountId, accountScheme, statementId, openingBalance, closingBalance, additionalBalances,
    items, currency, exponent, startMs, endMs } = statement;
  const signed = (amount: string) => {
    const value = decimal(amount, exponent).replace(/^-/, "");
    const precision = value.includes(".") ? value.replace(/0+$/, "") : value;
    const [whole, fraction = ""] = precision.split(".");
    check(whole!.replace(/^0/, "").length + fraction.length <= 18 && fraction.length <= 5, "Amt", "InvalidAmount");
    return `<Amt Ccy="${currency}">${value}</Amt><CdtDbtInd>${amount.startsWith("-") ? "DBIT" : "CRDT"}</CdtDbtInd>`;
  };
  const balance = (code: string, value: StatementBalance) =>
    `<Bal><Tp><CdOrPrtry>${tag("Cd", code)}</CdOrPrtry></Tp>${signed(value.amountMinor)}` +
    `<Dt><DtTm>${iso(value.dateMs)}</DtTm></Dt></Bal>\n`;
  const account = accountScheme === "IBAN" ? tag("IBAN", accountId) : `<Othr>${tag("Id", accountId, 34)}</Othr>`;
  const header = `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt>\n` +
    `<GrpHdr>${tag("MsgId", statementId, 35)}<CreDtTm>${iso(endMs)}</CreDtTm></GrpHdr>\n` +
    `<Stmt>${tag("Id", statementId, 35)}<FrToDt><FrDtTm>${iso(startMs)}</FrDtTm><ToDtTm>${iso(endMs)}</ToDtTm></FrToDt>` +
    `<Acct><Id>${account}</Id><Ccy>${currency}</Ccy></Acct>\n` +
    balance("OPBD", openingBalance) + balance("CLBD", closingBalance) +
    additionalBalances.map(value => balance(value.code, value)).join("");
  return emit(header, items, (item, index) => {
    check(item.id === itemId("camt", accountId, statementId, String(index)), "id");
    const meta = item.metadata!;
    return "<Ntry>" + (meta.entryRef ? tag("NtryRef", meta.entryRef, 35) : "") + signed(item.amountMinor) +
      (meta.reversal ? tag("RvslInd", meta.reversal) : "") + "<Sts><Cd>BOOK</Cd></Sts>" +
      (meta.bookingDateMs ? `<BookgDt><DtTm>${iso(meta.bookingDateMs)}</DtTm></BookgDt>` : "") +
      (meta.valueDateMs ? `<ValDt><DtTm>${iso(meta.valueDateMs)}</DtTm></ValDt>` : "") +
      (meta.acctSvcrRef ? tag("AcctSvcrRef", meta.acctSvcrRef, 35) : "") +
      bankCode(meta) + transactionDetails(item, meta) + "</Ntry>\n";
  }, "</Stmt></BkToCstmrStmt></Document>\n");
}
