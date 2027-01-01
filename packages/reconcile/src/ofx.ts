import type { Item } from "./types.js";
import {
  check, decimal, epoch, iso, itemId, minor, parseAmount, scale, validate,
  type Statement, type StatementBalance, type StatementLoss, type StatementOptions,
} from "./statement.js";
import { child, children, emit, optional, parseXml, placements, required, tag, text, trackFields, type Element } from "./statement-xml.js";

export { StatementError, type StatementBalance, type StatementErrorCode, type StatementLoss, type StatementOptions } from "./statement.js";

export type OfxStatement = Statement & {
  kind: "bank" | "creditCard";
  accountId: string;
  bankId?: string;
  accountType?: string;
  ledgerBalance: StatementBalance;
  availableBalance?: StatementBalance;
};

const accountTypes = ["CHECKING", "SAVINGS", "MONEYMRKT", "CREDITLINE", "CD"];
const ofx22Currencies = new Set((
  "AED AFA ALL AMD ANG AOA ARS AUD AWG AZM BAM BBD BDT BGL BHD BIF BMD BND BOB BRL BSD BTN BWP BYR BZD CAD CDF CHF " +
  "CLP CNY COP CRC CUP CVE CYP CZK DJF DKK DOP DZD EEK EGP ERN ETB EUR FJD FKP GBP GEL GGP GHC GIP GMD GNF GTQ GYD " +
  "HKD HNL HRK HTG HUF IDR ILS IMP INR IQD IRR ISK JEP JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR " +
  "LRD LSL LTL LVL LYD MAD MDL MGF MKD MMK MNT MOP MRO MTL MUR MVR MWK MXN MYR MZM NAD NGN NIO NOK NPR NZD OMR PAB " +
  "PEN PGK PHP PKR PLN PYG QAR ROL RUR RWF SAR SBD SCR SDD SEK SGD SHP SIT SKK SLL SOS SPL SRG STD SVC SYP SZL THB " +
  "TJS TMM TND TOP TRL TTD TVD TWD TZS UAH UGX USD UYU UZS VEB VND VUV WST XAF XAG XAU XCD XDR XOF XPD XPF XPT YER YUM ZAR ZMK ZWD"
).split(" "));
const transactionTypes = new Set("CREDIT DEBIT INT DIV FEE SRVCHG DEP ATM POS XFER CHECK PAYMENT CASH DIRECTDEP DIRECTDEBIT REPEATPMT HOLD OTHER".split(" "));
const keys = ["fitId", "trnType", "checkNum"];
const datePattern = /^(\d{4})(\d\d)(\d\d)(?:(\d\d)(\d\d)(\d\d)(?:\.(\d{1,3}))?(?:\[([+-]?)(\d{1,2})(?:\.(\d{1,3}))?(?::[A-Za-z][A-Za-z0-9 _+-]{0,19})?\])?)?$/;

function ofxDate(value: string, end = false): string {
  const parts = datePattern.exec(value);
  check(parts, "OFX date", "InvalidDate");
  const [, year, month, day, hour, minute, second, ms, sign, zone, fraction] = parts;
  const millis = end && !hour ? "999" : ms ?? "000";
  const time = hour ? `${hour}:${minute}:${second}` : end ? "23:59:59" : "00:00:00";
  const thousandths = Number((fraction ?? "").padEnd(3, "0")) * 60;
  check(thousandths % 1000 === 0, "offset", "InvalidDate");
  const minutes = Number(zone ?? 0) * 60 + thousandths / 1000;
  return epoch(`${year}-${month}-${day}`, time, millis, sign === "-" ? -minutes : minutes);
}

function stamp(ms: string): string {
  return iso(ms).replace(/[-T:]/g, "").replace("Z", "[0:GMT]");
}

function normalize(fitId: string): string {
  return fitId.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

function opening(ledger: string, items: readonly Item[]) {
  return minor(String(items.reduce((sum, item) => sum - BigInt(item.amountMinor), BigInt(ledger))));
}

function response(root: Element) {
  check(root.name === "OFX", "OFX");
  const bank = child(child(root, "BANKMSGSRSV1"), "STMTTRNRS");
  const card = child(child(root, "CREDITCARDMSGSRSV1"), "CCSTMTTRNRS");
  for (const wrapper of [child(child(root, "SIGNONMSGSRSV1"), "SONRS"), bank, card]) {
    const status = child(wrapper, "STATUS");
    if (status) check(text(status, "CODE") === "0" && optional(status, "SEVERITY") !== "ERROR", "STATUS");
  }
  const data = child(bank ?? root, "STMTRS") ?? required(card ?? root, "CCSTMTRS");
  const list = required(data, "BANKTRANLIST");
  check(list.children.every(element => ["DTSTART", "DTEND", "STMTTRN"].includes(element.name)), "BANKTRANLIST", "Unsupported");
  const rows = children(list, "STMTTRN");
  check(rows.length <= 16384, "STMTTRN", "LimitExceeded");
  placements(root, {
    STMTRS: data.name === "STMTRS" ? 1 : 0, CCSTMTRS: data.name === "CCSTMTRS" ? 1 : 0,
    STMTTRN: rows.length, BANKTRANLIST: 1, LEDGERBAL: 1, CORRECTFITID: 0, CORRECTACTION: 0,
    BANKTRANLISTP: 0, INVSTMTRS: 0, LOANSTMTRS: 0,
  });
  return { data, list, rows };
}

export function importOfx(input: string, options: StatementOptions = {}): OfxStatement {
  const { data, list, rows } = response(parseXml(input, true));
  const card = data.name === "CCSTMTRS";
  const account = required(data, card ? "CCACCTFROM" : "BANKACCTFROM");
  const accountId = text(account, "ACCTID");
  const currency = text(data, "CURDEF");
  const exponent = scale(currency, options);
  const startMs = ofxDate(text(list, "DTSTART"));
  const endMs = ofxDate(text(list, "DTEND"), true);
  const balance = (element: Element) => ({
    amountMinor: parseAmount(text(element, "BALAMT"), exponent),
    dateMs: ofxDate(text(element, "DTASOF")),
  });
  const ledgerBalance = balance(required(data, "LEDGERBAL"));
  const available = child(data, "AVAILBAL");
  const losses: StatementLoss[] = [];
  const items = rows.map((row, index): Item => {
    const read = trackFields();
    const alternate = read.child(row, "CURRENCY");
    if (alternate) check(read.text(alternate, "CURSYM") === currency, "CURRENCY", "InvalidCurrency");
    const fitId = read.text(row, "FITID");
    const ref = normalize(fitId);
    const amountMinor = parseAmount(read.text(row, "TRNAMT"), exponent);
    const trnType = read.optional(row, "TRNTYPE") ?? (amountMinor.startsWith("-") ? "DEBIT" : "CREDIT");
    check(transactionTypes.has(trnType), "TRNTYPE", "Unsupported");
    const checkNum = description(read.child(row, "CHECKNUM"));
    const counterparty = description(read.child(row, "NAME")) ?? description(read.child(row, "EXTDNAME")) ??
      read.optional(read.child(row, "PAYEE"), "NAME");
    const memo = description(read.child(row, "MEMO"));
    const dateMs = ofxDate(read.text(row, "DTPOSTED"));
    read.report(row, `STMTTRN[${index + 1}]`, losses);
    return {
      id: itemId("ofx", accountId, ref), side: "left", currency, amountMinor, dateMs,
      ref, ...(counterparty && { counterparty }), ...(memo && { memo }),
      metadata: { fitId, trnType, ...(checkNum && { checkNum }) },
    };
  });
  const statement: OfxStatement = {
    kind: card ? "creditCard" : "bank", accountId,
    ...(!card && { bankId: text(account, "BANKID"), accountType: text(account, "ACCTTYPE") }),
    currency, exponent, startMs, endMs, items, ledgerBalance,
    ...(available && { availableBalance: balance(available) }),
    period: { currency, cutoffMs: endMs, statementStartMinor: opening(ledgerBalance.amountMinor, items),
      statementEndMinor: ledgerBalance.amountMinor },
    ...(losses.length > 0 && { losses }),
  };
  if (!card) check(accountTypes.includes(statement.accountType!), "ACCTTYPE", "Unsupported");
  validate(statement, keys);
  return statement;
}

function description(element: Element | undefined) {
  if (!element) return undefined;
  check(!element.children.length, element.name);
  return element.text || undefined;
}

export function exportOfx(statement: OfxStatement): string {
  validate(statement, keys);
  const { accountId, accountType, bankId, kind, items, ledgerBalance, availableBalance, period, currency, exponent } = statement;
  const card = kind === "creditCard";
  check(ofx22Currencies.has(currency), "OFX 2.2 CURDEF", "Unsupported");
  check(card ? accountType === undefined && bankId === undefined :
    kind === "bank" && accountType && accountTypes.includes(accountType) && bankId, "account");
  check(ledgerBalance && ledgerBalance.amountMinor === period.statementEndMinor &&
    opening(ledgerBalance.amountMinor, items) === period.statementStartMinor, "period");
  const account = tag("ACCTID", accountId, 22);
  const from = card ? `<CCACCTFROM>${account}</CCACCTFROM>` :
    `<BANKACCTFROM>${tag("BANKID", bankId!, 9)}${account}${tag("ACCTTYPE", accountType!)}</BANKACCTFROM>`;
  const messages = card ? "CREDITCARDMSGSRSV1" : "BANKMSGSRSV1";
  const wrapper = card ? "CCSTMTTRNRS" : "STMTTRNRS";
  const response = card ? "CCSTMTRS" : "STMTRS";
  const status = "<STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>";
  const balance = (name: string, value: StatementBalance) => {
    check(value, name);
    return `<${name}><BALAMT>${decimal(value.amountMinor, exponent)}</BALAMT><DTASOF>${stamp(value.dateMs)}</DTASOF></${name}>`;
  };
  const header = `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>\n` +
    `<ofx:OFX xmlns:ofx="http://ofx.net/types/2003/04">\n<SIGNONMSGSRSV1><SONRS>${status}` +
    `<DTSERVER>${stamp(ledgerBalance.dateMs)}</DTSERVER><LANGUAGE>ENG</LANGUAGE></SONRS></SIGNONMSGSRSV1>\n` +
    `<${messages}><${wrapper}><TRNUID>0</TRNUID>${status}<${response}><CURDEF>${currency}</CURDEF>${from}\n` +
    `<BANKTRANLIST><DTSTART>${stamp(statement.startMs)}</DTSTART><DTEND>${stamp(statement.endMs)}</DTEND>\n`;
  const footer = `</BANKTRANLIST>${balance("LEDGERBAL", ledgerBalance)}` +
    (availableBalance === undefined ? "" : balance("AVAILBAL", availableBalance)) +
    `</${response}></${wrapper}></${messages}>\n</ofx:OFX>\n`;
  return emit(header, items, item => {
    const { fitId, checkNum, trnType } = item.metadata ?? {};
    check(fitId && normalize(fitId) === item.ref && item.id === itemId("ofx", accountId, item.ref), "FITID");
    check(trnType && transactionTypes.has(trnType), "TRNTYPE");
    const name = item.counterparty;
    return `<STMTTRN><TRNTYPE>${trnType}</TRNTYPE><DTPOSTED>${stamp(item.dateMs)}</DTPOSTED>` +
      `<TRNAMT>${decimal(item.amountMinor, exponent)}</TRNAMT>${tag("FITID", fitId, 255)}` +
      (checkNum ? tag("CHECKNUM", checkNum, 12) : "") +
      (name ? tag([...name].length > 32 ? "EXTDNAME" : "NAME", name, 100) : "") +
      (item.memo ? tag("MEMO", item.memo, 255) : "") + "</STMTTRN>\n";
  }, footer);
}
