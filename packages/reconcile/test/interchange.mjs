import { exportOfx, importOfx } from "@mayotray/reconcile/ofx";
import { exportCamt053, importCamt053 } from "@mayotray/reconcile/camt053";

export const bank = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:USASCII
CHARSET:1252
COMPRESSION:NONE
OLDFILEUID:NONE
NEWFILEUID:NONE

<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS>
<DTSERVER>20270101000000[-5:EST]
<LANGUAGE>ENG
<FI><ORG>Bank<FID>100</FI><INTU.BID>100
</SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1><STMTTRNRS><TRNUID>0<STATUS><CODE>0<SEVERITY>INFO</STATUS>
<STMTRS><CURDEF>USD
<BANKACCTFROM><BANKID>123456789<ACCTID>00001234<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20261201
<DTEND>20261231235959.999[-5:EST]
<STMTTRN>
<TRNTYPE>CHECK
<DTPOSTED>20261201210506.007[-5:EST]
<TRNAMT>-125.50
<FITID>2026120101
<CHECKNUM>0042
<NAME>Parts & Tools
<MEMO>Restock &amp; freight
</STMTTRN>
<STMTTRN><TRNTYPE>DIRECTDEP<DTPOSTED>20261205<TRNAMT>+250.0<FITID> Transfer-A <NAME>Office</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL><BALAMT>1124.50<DTASOF>20261231235959.999[-5:EST]</LEDGERBAL>
<AVAILBAL><BALAMT>1100<DTASOF>20261231</AVAILBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

export const card = `<?xml version="1.0" encoding="UTF-8"?>
<?OFX OFXHEADER="200" VERSION="211" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>
<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>
<DTSERVER>20261231</DTSERVER><LANGUAGE>ENG</LANGUAGE></SONRS></SIGNONMSGSRSV1>
<CREDITCARDMSGSRSV1><CCSTMTTRNRS><TRNUID>0</TRNUID><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>
<CCSTMTRS><CURDEF>KWD</CURDEF><CCACCTFROM><ACCTID>00002222</ACCTID></CCACCTFROM>
<BANKTRANLIST><DTSTART>20261201</DTSTART><DTEND>20261231</DTEND>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261204130000.750[+3:AST]</DTPOSTED>
<TRNAMT>-3.705</TRNAMT><FITID>INV/123</FITID><NAME>Caf&#xE9; &amp; Co</NAME><MEMO>Lunch &lt;4&gt;</MEMO></STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>-13.705</BALAMT><DTASOF>20261231</DTASOF></LEDGERBAL>
</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;

export const camt = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<BkToCstmrStmt><GrpHdr><MsgId>msg-12</MsgId><CreDtTm>2027-01-01T00:00:00Z</CreDtTm></GrpHdr>
<Stmt><Id>2026-12</Id><CreDtTm>2027-01-01T00:00:00Z</CreDtTm>
<Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">20.00</Amt>
<CdtDbtInd>DBIT</CdtDbtInd><Dt><Dt>2026-12-01</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">35.25</Amt>
<CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-31</Dt></Dt></Bal>
<Ntry><NtryRef>1</NtryRef><Amt Ccy="EUR">65.50</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts>
<BookgDt><DtTm>2026-12-03T00:10:00.123+01:00</DtTm></BookgDt><ValDt><Dt>2026-12-04</Dt></ValDt>
<AcctSvcrRef>PAY-1</AcctSvcrRef>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>RCDT</Cd><SubFmlyCd>ESCT</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls><Refs><EndToEndId>inv-1</EndToEndId></Refs>
<RltdPties><Dbtr><Nm>Müller &amp; Co</Nm></Dbtr><Cdtr><Nm>Us</Nm></Cdtr></RltdPties>
<RmtInf><Ustrd>Invoice 1</Ustrd><Ustrd>Part 2</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
<Ntry><Amt Ccy="EUR">10.25</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>BOOK</Sts>
<ValDt><Dt>2026-12-31</Dt></ValDt>
<BkTxCd><Prtry><Cd>234</Cd><Issr>Bank</Issr></Prtry></BkTxCd>
<NtryDtls><TxDtls><Refs><EndToEndId>inv-2</EndToEndId></Refs>
<RltdPties><Dbtr><Nm>Us</Nm></Dbtr><Cdtr><Nm>Seller</Nm></Cdtr></RltdPties>
<RmtInf><Ustrd><![CDATA[Tools <A>]]></Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;

export const isoExceptions = [
  [0, "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"],
  [3, "BHD IQD JOD KWD LYD OMR TND"],
  [4, "CLF UYW"],
].flatMap(([exponent, codes]) => codes.split(" ").map(currency => ({
  currency, exponent,
  ofx: card.replace("KWD", currency).replace("-13.705", "12").replace("-3.705", "12"),
  camt053: camt.replaceAll("EUR", currency).replace(">20.00<", ">20<")
    .replace(`>35.25</Amt>\n<CdtDbtInd>CRDT`, `>18</Amt>\n<CdtDbtInd>DBIT`)
    .replace(">65.50<", ">12<").replace(">10.25<", ">10<"),
})));

export function interchange(kit, ctx) {
  const cases = [
    [bank, importOfx, exportOfx, "USD", "100000", "112450", [["2026120101", "-12550"], ["transfer-a", "25000"]]],
    [card, importOfx, exportOfx, "KWD", "-10000", "-13705", [["inv/123", "-3705"]]],
    [camt, importCamt053, exportCamt053, "EUR", "-2000", "3525", [["pay-1", "6550"], ["inv-2", "-1025"]]],
  ];
  return cases.map(([input, read, write, currency, start, end, records]) => {
    const statement = read(input);
    const xml = write(statement);
    const restored = read(xml);
    if (JSON.stringify(statement) !== JSON.stringify(restored)) throw Error("Round trip changed statement");
    const book = records.map(([ref, amountMinor], index) => ({
      ref, amountMinor, id: `book-${index}`, side: "right", currency, dateMs: "1797033600000",
    }));
    const args = state => ({ ctx, state, baseTx: state.tx });
    const added = kit.addItems({ ...args(kit.init({ ctx }).state), items: [...statement.items, ...book] });
    const matched = kit.autoMatch({ ...args(added.state), rules: [{ id: "reference", kind: "exact_ref_amount" }] });
    const { certificate } = kit.closePeriod({ ...args(matched.state), ...statement.period });
    if (!certificate.balanced || certificate.inTransit.length || certificate.period.statementStartMinor !== start ||
        certificate.period.statementEndMinor !== end) throw Error("Statement did not match the books");
    return { statement, xml, certificate };
  });
}
