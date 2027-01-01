import { describe, expect, it } from "vitest";
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";
import { exportOfx, importOfx, StatementError } from "@mayotray/reconcile/ofx";
import { exportCamt053, importCamt053 } from "@mayotray/reconcile/camt053";
import { bank, camt, card, interchange, isoExceptions } from "./interchange.mjs";
import { ctx } from "./statement.mjs";

function refused(fn, code) {
  expect(fn).toThrow(expect.toSatisfy(error => error instanceof StatementError && (!code || error.code === code)));
}

const ms = iso => String(Date.parse(iso));

it("closes SGML, XML card and camt.053 statements against independent books in the shipped guest", () => {
  const kit = createReconcile({ wasm: loadReconcileWasm() });
  const results = interchange(kit, ctx);
  expect(results.map(({ certificate }) => certificate.clearedLeftMinor)).toEqual(["12450", "-3705", "5525"]);
  expect(results.every(({ certificate }) => certificate.balanced && !certificate.exceptions.length)).toBe(true);
});

it.each(isoExceptions)("uses ISO 4217 minor units for OFX and CAMT.053 imports of $currency", ({
  currency, exponent, ofx, camt053,
}) => {
  const statements = [importOfx(ofx), importCamt053(camt053)];
  for (const statement of statements) {
    expect(statement).toMatchObject({ currency, exponent });
    expect(statement.items[0].amountMinor).toBe("12" + "0".repeat(exponent));
  }
  const xml = exportCamt053(statements[1]);
  expect(xml).toContain(`<Amt Ccy="${currency}">${exponent ? `12.${"0".repeat(exponent)}` : "12"}</Amt>`);
  expect(importCamt053(xml)).toEqual(statements[1]);
});

describe("OFX", () => {
  it("reads unclosed SGML fields, preserves text and emits fully closed bank XML", () => {
    const statement = importOfx("\uFEFF" + bank.replaceAll("\n", "\r\n"));
    expect(statement).not.toHaveProperty("losses");
    expect(statement).toMatchObject({
      kind: "bank", bankId: "123456789", accountId: "00001234", accountType: "CHECKING",
      currency: "USD", exponent: 2, startMs: ms("2026-12-01T00:00:00Z"), endMs: ms("2027-01-01T04:59:59.999Z"),
      ledgerBalance: { amountMinor: "112450", dateMs: ms("2027-01-01T04:59:59.999Z") },
      availableBalance: { amountMinor: "110000", dateMs: ms("2026-12-31T00:00:00Z") },
    });
    expect(statement.items[0]).toMatchObject({
      side: "left", amountMinor: "-12550", ref: "2026120101", dateMs: ms("2026-12-02T02:05:06.007Z"),
      counterparty: "Parts & Tools", memo: "Restock & freight", metadata: { checkNum: "0042", trnType: "CHECK" },
    });
    expect(statement.items[1]).toMatchObject({ ref: "transfer-a", metadata: { fitId: "Transfer-A" } });
    const xml = exportOfx(statement);
    expect(xml).toContain('VERSION="220"');
    expect(xml).toContain("<TRNAMT>-125.50</TRNAMT>");
    expect(xml).toContain("<NAME>Parts &amp; Tools</NAME>");
    expect(importOfx(xml)).toEqual(statement);
    expect(exportOfx(importOfx(xml))).toBe(xml);
  });

  it("reports unclosed OFX reference, category and extension fields without changing the statement", () => {
    const source = bank.replace("<MEMO>Restock &amp; freight", "$&\n<REFNUM>R-9\n<SIC>5411")
      .replace("<NAME>Office", "$&<BANKNOTE>Needs review");
    const { losses, ...statement } = importOfx(source);
    expect(statement).toEqual(importOfx(bank));
    expect(losses).toEqual([
      { location: "STMTTRN[1]", field: "REFNUM" },
      { location: "STMTTRN[1]", field: "SIC" },
      { location: "STMTTRN[2]", field: "BANKNOTE" },
    ]);
  });

  it("reports unread fields inside OFX payee and currency aggregates and in bypassed name alternatives", () => {
    const source = card.replace(/<NAME>(.*?)<\/NAME>/,
      "<PAYEE><NAME>$1</NAME><CITY>Example</CITY></PAYEE>")
      .replace("</STMTTRN>", "<CURRENCY><CURRATE>1.0</CURRATE><CURSYM>KWD</CURSYM></CURRENCY></STMTTRN>");
    const { losses, ...statement } = importOfx(source);
    expect(statement).toEqual(importOfx(card));
    expect(losses).toEqual([
      { location: "STMTTRN[1]/PAYEE", field: "CITY" },
      { location: "STMTTRN[1]/CURRENCY", field: "CURRATE" },
    ]);
    const preferred = importOfx(source.replace("<PAYEE>", "<NAME>Primary</NAME><EXTDNAME>Secondary</EXTDNAME><PAYEE>"));
    expect(preferred.items[0].counterparty).toBe("Primary");
    expect(preferred.losses).toEqual([
      { location: "STMTTRN[1]", field: "EXTDNAME" },
      { location: "STMTTRN[1]", field: "PAYEE" },
      { location: "STMTTRN[1]/CURRENCY", field: "CURRATE" },
    ]);
    refused(() => importOfx(source.replace("<CURSYM>KWD", "<CURSYM>EUR")), "InvalidCurrency");
  });

  it("keeps a stable account-scoped ID and rejects duplicate normalized references", () => {
    const id = importOfx(bank).items[1].id;
    expect(importOfx(bank.replace(" Transfer-A ", "transfer-A")).items[1].id).toBe(id);
    expect(importOfx(bank.replace("00001234", "00001235")).items[1].id).not.toBe(id);
    refused(() => importOfx(bank.replace("2026120101", "TRANSFER-A")), "DuplicateId");
  });

  it("bounds leaf values without charging indentation between thousands of SGML transactions", () => {
    const rows = Array.from({ length: 5000 }, (_, i) =>
      `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-1.01<FITID>${i}<MEMO></STMTTRN>`);
    const source = bank.replace(/<STMTTRN>[\s\S]*<\/STMTTRN>/, rows.join("\n    "));
    const statement = importOfx(source);
    expect(statement.items.length).toBe(5000);
    expect(statement.period.statementStartMinor).toBe("617450");
    expect(importOfx(exportOfx(statement)).items.at(-1)).toEqual(statement.items.at(-1));
  });

  it("converts fractional hour offsets and numeric entities without ambient time zone or rounding", () => {
    const statement = importOfx(card.replace("+3:AST", "+5.75:NPT"));
    expect(statement.kind).toBe("creditCard");
    expect(statement.items[0]).toMatchObject({
      dateMs: ms("2026-12-04T07:15:00.750Z"), amountMinor: "-3705", ref: "inv/123",
      memo: "Lunch <4>", counterparty: "Café & Co",
    });
    expect(importOfx(exportOfx(statement))).toEqual(statement);
  });

  it.each([
    ["JPY", "-9007199254740993", "-9007199254740993", 0],
    ["KWD", "0.0010", "1", 3],
    ["GBP", "-92233720368547758.08", "-9223372036854775808", 2],
    ["EUR", "+92233720368547758.07", "9223372036854775807", 2],
    ["USD", "000001.2300000", "123", 2],
  ])("does exact %s string arithmetic for %s", (currency, amount, expected, exponent) => {
    const source = card.replace("KWD", currency).replace("-13.705", amount).replace("-3.705", amount);
    const statement = importOfx(source);
    expect(statement.exponent).toBe(exponent);
    expect(statement.items[0].amountMinor).toBe(expected);
    expect(statement.period.statementStartMinor).toBe("0");
    expect(importOfx(exportOfx(statement))).toEqual(statement);
  });

  it("requires an explicit override for unknown units and reuses the same scale on output", () => {
    const source = card.replace("KWD", "ZZZ");
    refused(() => importOfx(source), "InvalidCurrency");
    refused(() => exportOfx(importOfx(source, { exponent: 6 })), "Unsupported");
    const indexed = importOfx(card.replace("KWD", "CLF").replace("-3.705", "0.0012"));
    expect(indexed.items[0].amountMinor).toBe("12");
    refused(() => exportOfx(indexed), "Unsupported");
    const statement = importOfx(card, { exponent: 6 });
    expect(statement.items[0].amountMinor).toBe("-3705000");
    expect(importOfx(exportOfx(statement), { exponent: 6 })).toEqual(statement);
    for (const exponent of [null, -1, 2.1, 10, "2", Infinity]) {
      refused(() => importOfx(source, { exponent }), "InvalidCurrency");
    }
  });

  it("refuses inexact amounts, impossible dates, invalid responses and ambiguous statement structure", () => {
    for (const value of ["0", "-0.000", "-0.0001", "1,000", "1e3", "0x10", "--7", "9223372036854775.808", "-9223372036854775.809"]) {
      refused(() => importOfx(card.replace("-3.705", value)), "InvalidAmount");
    }
    for (const value of ["20260229", "20261232230000", "20261201240000", "20261201120000.0001",
      "20261201120000[15]", "20261201120000[-3.111]", "20261130", "20261201235960", "20261201Z"]) {
      refused(() => importOfx(card.replace("20261204130000.750[+3:AST]", value)), "InvalidDate");
    }
    for (const source of [
      bank.replace("VERSION:102", "VERSION:220"), bank.replace("DATA:OFXSGML", "DATA:OFXSGML\nDATA:OFXSGML"),
      bank.replace("CODE>0", "CODE>2000"), bank.replace("</STMTTRN>", ""), bank.replace("FITID>2026120101", "FITID> "),
      card.replace("</FITID>", ""), card.replace("VERSION=\"211\"", "VERSION=\"100\""),
      card.replace("</STMTTRN>", "<CORRECTACTION>DELETE</CORRECTACTION></STMTTRN>"),
      card.replace("</CCSTMTRS>", "<CCSTMTRS/></CCSTMTRS>"), card.replace("</OFX>", "<STMTTRN/></OFX>"),
      card.replace("</CCSTMTRS>", "<BANKTRANLISTP/></CCSTMTRS>"), card.replace("</TRNAMT>", "</TRNAMT><TRNAMT>5</TRNAMT>"),
    ]) refused(() => importOfx(source));
  });
});

describe("camt.053", () => {
  it("reads booked balance signs, service references, parties and both date choices", () => {
    const statement = importCamt053(camt);
    expect(statement).not.toHaveProperty("losses");
    expect(statement).toMatchObject({
      currency: "EUR", accountScheme: "IBAN", openingBalance: { amountMinor: "-2000" },
      closingBalance: { amountMinor: "3525" }, endMs: ms("2026-12-31T23:59:59.999Z"),
    });
    expect(statement.items[0]).toMatchObject({
      amountMinor: "6550", ref: "PAY-1", counterparty: "Müller & Co", memo: "Invoice 1\nPart 2",
      dateMs: ms("2026-12-02T23:10:00.123Z"), metadata: {
        endToEndId: "inv-1", valueDateMs: ms("2026-12-04T00:00:00Z"), subFamily: "ESCT",
      },
    });
    expect(statement.items[1]).toMatchObject({
      amountMinor: "-1025", ref: "inv-2", counterparty: "Seller", memo: "Tools <A>", dateMs: ms("2026-12-31T00:00:00Z"),
    });
    const exported = exportCamt053(statement);
    expect(exported).toContain("<Dbtr><Pty><Nm>Müller &amp; Co</Nm></Pty></Dbtr>");
    expect(exported).toContain("<Sts><Cd>BOOK</Cd></Sts>");
    expect(importCamt053(exported)).toEqual(statement);
    expect(exportCamt053(importCamt053(exported))).toBe(exported);
  });

  it("reports CAMT entry and transaction losses without changing projected amounts or references", () => {
    const charges = '<Chrgs><Rcrd><Amt Ccy="EUR">5.00</Amt><CdtDbtInd>DBIT</CdtDbtInd></Rcrd></Chrgs>';
    const source = camt.replace("</BkTxCd>", "$&" + charges)
      .replace("</Refs>", "<TxId>bank-tx-1</TxId>$&")
      .replace("<Dbtr><Nm>Müller &amp; Co</Nm></Dbtr>",
        "<Dbtr><Pty><Nm>Müller &amp; Co</Nm><PstlAdr><TwnNm>Example</TwnNm></PstlAdr></Pty></Dbtr>")
      .replace("</RmtInf>", `$&${charges}<RtrInf><Rsn><Cd>AC04</Cd></Rsn></RtrInf><AddtlTxInf>Bank note</AddtlTxInf>`)
      .replace("</NtryDtls></Ntry>", "</NtryDtls><AddtlNtryInf>RETURNED: account closed</AddtlNtryInf></Ntry>")
      .replace("</Ntry>\n</Stmt>", "<AddtlNtryInf>More details</AddtlNtryInf>$&");
    const imported = importCamt053(source);
    const { losses, ...statement } = imported;
    const tx = "Ntry[1]/NtryDtls/TxDtls";
    expect(statement).toEqual(importCamt053(camt));
    expect(losses).toEqual([
      { location: "Ntry[1]", field: "Chrgs" },
      { location: `${tx}/Refs`, field: "TxId" },
      { location: `${tx}/RltdPties/Dbtr/Pty`, field: "PstlAdr" },
      { location: tx, field: "Chrgs" },
      { location: tx, field: "RtrInf" },
      { location: tx, field: "AddtlTxInf" },
      { location: "Ntry[1]", field: "AddtlNtryInf" },
      { location: "Ntry[2]", field: "AddtlNtryInf" },
    ]);
    expect(importCamt053(exportCamt053(imported))).toEqual(statement);
  });

  it("supports .02–.08 namespace prefixes, other accounts and extra balance types", () => {
    const source = camt.replace("<IBAN>DE89370400440532013000</IBAN>", "<Othr><Id>account</Id></Othr>")
      .replace("<Ccy>EUR</Ccy>", "").replace("PAY-1", "NOTPROVIDED")
      .replace("<Refs>", "<Refs><AcctSvcrRef>tx-1</AcctSvcrRef>")
      .replace("<Ntry>", `<Bal><Tp><CdOrPrtry><Cd>CLAV</Cd></CdOrPrtry></Tp><Amt Ccy='EUR'>25</Amt>
        <CdtDbtInd>CRDT</CdtDbtInd><Dt><DtTm>2026-12-31T23:59:59Z</DtTm></Dt></Bal><Ntry>`);
    for (let version = 2; version <= 8; version++) {
      let document = source.replace("001.02", `001.0${version}`);
      if (version >= 3 && version <= 6) {
        document = document.replace("inv-1</EndToEndId></Refs>", '$&<Amt Ccy="EUR">65.50</Amt><CdtDbtInd>CRDT</CdtDbtInd>')
          .replace("inv-2</EndToEndId></Refs>", '$&<Amt Ccy="EUR">10.25</Amt><CdtDbtInd>DBIT</CdtDbtInd>');
      }
      if (version >= 7) {
        document = document.replaceAll("<Sts>BOOK</Sts>", "<Sts><Cd>BOOK</Cd></Sts>")
          .replaceAll("<Nm>", "<Pty><Nm>").replaceAll("</Nm>", "</Nm></Pty>");
      }
      const xml = document.replace("xmlns=", "xmlns:s=").replace(/<(\/?)([A-Za-z])/g, "<$1s:$2");
      const statement = importCamt053(xml);
      expect(statement.additionalBalances[0]).toMatchObject({ code: "CLAV", amountMinor: "2500" });
      expect(statement.items[0].ref).toBe("tx-1");
      expect(importCamt053(exportCamt053(statement))).toEqual(statement);
    }
  });

  it("never derives a missing or matching balance over bank-supplied amounts", () => {
    const statement = importCamt053(camt.replace("35.25", "35.24"));
    expect(statement.period.statementEndMinor).toBe("3524");
    refused(() => importCamt053(camt.replace("OPBD", "CLBD")));
    refused(() => importCamt053(camt.replace("CLBD", "CLAV")));
  });

  it("refuses mismatched currencies, batches, invalid directions and non-booked entries", () => {
    for (const [before, after] of [
      ['Ccy="EUR"', 'Ccy="USD"'], ["BOOK", "PDNG"], ["DBIT", "D"], ["65.50", "-65.50"], ["65.50", "65.501"],
      ["65.50", "92233720368547758.08"], ["2026-12-04", "2026-04-31"], ["+01:00", "-01:60"], [".123+", ".1234+"],
      ["001.02", "001.09"], ["</TxDtls>", "</TxDtls><TxDtls/>"], ["</Stmt>", "</Stmt><Stmt/>"],
      ["<NtryDtls>", "<NtryDtls><Btch/>"], ["<RmtInf>", "<RmtInf><Strd/>"], ["<Ntry>", "<Ntr/> <Ntry>"],
      ["</Refs>", '</Refs><Amt Ccy="USD">65.50</Amt>'], ["</Refs>", '</Refs><Amt Ccy="EUR">65.40</Amt>'],
      ["</Refs>", "</Refs><CdtDbtInd>DBIT</CdtDbtInd>"],
      ["</GrpHdr>", "<MsgPgntn><PgNb>1</PgNb><LastPgInd>false</LastPgInd></MsgPgntn></GrpHdr>"],
      ["<Amt Ccy=\"EUR\">65.50", "<Amt>65.50"], ["<Stmt>", "<Stmt xmlns='urn:other'>"],
    ]) refused(() => importCamt053(camt.replace(before, after)));
  });
});

describe("bounded interchange", () => {
  it("refuses declarations, malformed XML, undeclared references and mixed markup on both subpaths", () => {
    for (const [read, xml] of [[importOfx, card], [importCamt053, camt]]) {
      for (const injection of [
        "<!DOCTYPE x [<!ENTITY e 'hi'>]>", "<!ENTITY e 'hi'>", "<!DOCTYPE x SYSTEM 'file:///missing'>",
        "<a>&e;</a>", "<a>&#0;</a>", "<a>&#x110000;</a>", "<a>&#xD800;</a>", "<a>fish & chips</a>",
        "<a></A>", "<a x='1' x='2'/>", "<a x=1/>", "<a:b/>", "<!--a--b-->", "<a>]]></a>", "<?xml?>",
        "<a>plain<b/></a>", "<a>\u0000</a>", "<a>\ud800</a>", "<![CDATA[",
      ]) refused(() => read(xml.replace("\n", "\n" + injection)));
      refused(() => read(xml + "<extra/>"), "InvalidXml");
      refused(() => read(xml.slice(0, -7)), "InvalidXml");
      refused(() => read("<x>".repeat(33)), "LimitExceeded");
      refused(() => read("<x>" + "<y/>".repeat(131072) + "</x>"), "LimitExceeded");
      refused(() => read("<x>" + "a".repeat(65537)), "LimitExceeded");
      refused(() => read("é".repeat(4194305)), "LimitExceeded");
    }
    refused(() => importOfx(bank.replace("<OFX>", "<!DOCTYPE OFX><OFX>")), "InvalidXml");
    refused(() => importOfx(bank.replace("Office", "é".repeat(257))), "LimitExceeded");
    for (const entity of ["&unknown;", "&#0;", "&#xD800;", "&#x110000;", "&amp", "A&B"]) {
      refused(() => importOfx(card.replace("Lunch", entity)), "InvalidXml");
      refused(() => importCamt053(camt.replace("Invoice 1", entity)), "InvalidXml");
    }
  });

  it("escapes untrusted export strings exactly once and fails closed on invalid runtime inputs", () => {
    for (const [read, write, source] of [[importOfx, exportOfx, card], [importCamt053, exportCamt053, camt]]) {
      const statement = read(source);
      statement.items[0].memo = `x</MEMO><Injected a='"'>&lt;\r🧾`;
      const xml = write(statement);
      expect(xml).not.toContain("<Injected");
      expect(read(xml)).toEqual(statement);
      refused(() => write(null));
      refused(() => write({ ...statement, currency: 'USD"><Injected' }));
      refused(() => write({ ...statement, items: Array(16385).fill(statement.items[0]) }), "LimitExceeded");
      for (const patch of [
        { amountMinor: 1 }, { amountMinor: "01" }, { amountMinor: "9223372036854775808" },
        { amountMinor: "0" }, { dateMs: "3.14" }, { memo: "\u0001" }, { metadata: { other: "no" } },
      ]) refused(() => write({ ...statement, items: [{ ...statement.items[0], ...patch }] }));
    }
  });
});
