// 판매 로봇 시험용 가짜 이카운트 + 가짜 회사 앱 — 실제 이카운트에서 본 화면 순서를 그대로 흉내 낸다.
//  - 로그인을 누르면 다른 주소의 로그인 화면으로 옮겨 가고(잠깐 빈 화면), 그 뒤 「2단계 인증」 창이 뜨거나(twofa) 바로 들어간다
//  - 인증 창은 「모바일 기기등록」이 먼저 보이고 문자·메일은 smsDelay 뒤에 붙는다(2026-11-20 실제 화면)
//  - 문자를 고르면 숫자 6칸 + 「인증번호확인」. 맞는 번호는 654321
//  - 첫 화면은 homeDelay 뒤에 「판매조회」 글자가 보인다. homeBlankOnce 면 처음 한 번은 끝내 안 보인다(새로 고치면 보임)
//  - 판매조회 목록 요청은 BASE_DATE_FROM/TO · PAGE_SIZE(최대 200) · PAGE_CURRENT · WRITE_DATE_*(최초 작성일 조건) 를 따른다
//  - 재고현황: 첫 화면 「재고현황」 글자(noStockLink 면 없고 메뉴 검색으로만) → 목록 요청(PAGE_SIZE 최대 100 · ZERO_FLAG N 이면 재고 0 품목 뺌)
//    응답은 base64 로 감싸 보낸다. 열 이름 앞에 「INV.」 · 수량은 「1,234」 글자 · 마지막 쪽에 합계 줄(품목코드 없음). stockDup 이면 한 품목이 창고 구분 없이 두 줄
import http from "node:http";

export function startFake(opt = {}) {
  const o = { port: 8791, twofa: true, smsDelay: 3000, noSms: false, homeDelay: 2000, homeBlankOnce: false, noWriteFilter: false, codes: ["111111", "654321"], noCode: false, noStockLink: false, stockDup: false, alsoStock: false, stockCovered: false, widgetDecoy: false, searchEnterOnly: false, menuTreeOnly: false, noMenuData: false, enterWrong: false, slowLoginJs: false, pwNotice: false, items: "", cap: 0, repCap: 0, onceOnly: false, tableFirst: false, ...opt };
  const st = { push: null, ev: [], needs: 0, polls: 0, homeLoads: 0 };
  const TODAY = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const addD = (d, k) => new Date(Date.parse(d) + k * 864e5).toISOString().slice(0, 10);
  // 가짜 전표: 2024-12-01 ~ 2026-12-31 하루 2건. 보통 전표 날짜 하루 전에 입력. 3의 배수 날(오늘 뒤 20일 안)은 오늘 입력. 5의 배수 날 1번 전표는 오늘 고침(v=2)
  const ALL = [];
  for (let t = Date.parse("2024-12-01"); t <= Date.parse("2026-12-31"); t += 864e5) {
    const d = new Date(t).toISOString().slice(0, 10), dd = Number(d.slice(8));
    for (let k = 1; k <= 2; k++) {
      let cd = `${addD(d, -1)} 10:0${k}`; if (dd % 3 === 0 && d > TODAY && d < addD(TODAY, 20)) cd = `${TODAY} 14:0${k}`;
      let wd = cd, v = 1; if (dd % 5 === 0 && k === 1 && d < TODAY) { wd = `${TODAY} 09:3${k}`; v = 2; }
      ALL.push({ "SELL.IO_DATE_NO": `${d.replace(/-/g, "/")}-${k}`, "SELL.CUST_DES": k === 1 ? "가짜상사 가" : "가짜상사 나", "SELL.PROD_DES": "방염 동계 솜바지(2026) [32] 외 1건", "SELL.TOT_AMT": k === 1 ? 110000 : -11000, WDATE: `${wd}:12.345`, VERSION_NO: v, HID: `H${(Date.parse(d) / 864e5).toString(36)}Z${k}`, _cd: cd.slice(0, 10) });
    }
  }
  // 품목 줄 — 전표마다 두세 줄, 합계는 전표 금액과 같다. items: "report"(판매현황 응답에 줄) · "dom"(화면 표에만) · "slip"(판매현황엔 없고 전표를 열어야) · "wrong"(합계가 틀림)
  const itemsOf = (x) => { const m = x["SELL.IO_DATE_NO"].match(/(\d{4})\/(\d{2})\/(\d{2})\s*-\s*(\d+)/), tot = x["SELL.TOT_AMT"], a = Math.floor(tot / 2.2), b = Math.round(tot / 1.1) - a, vat = tot - a - b, va = Math.floor(vat / 2);
    const L = [[`NW/95`, "방염 솜점퍼(2026)", "95", 2, a, va], [`NW/100`, "방염 솜바지(2026)", "100", 1, b, vat - va], ["00022", "로젠택배(", "", 0, 0, 0]];
    return L.map(([cd, nm, sp, qty, sup, v], i) => ({ dt: m[1] + m[2] + m[3], no: Number(m[4]), c: x["SELL.CUST_DES"] || "가짜", cd, nm, sp, qty, sup: o.items === "wrong" && !i ? sup + 10 : sup, vat: v })); };
  // 가짜 재고: 130품목, 7의 배수 번째는 재고 0
  const STOCK = Array.from({ length: 130 }, (_, i) => ({ code: `NF${String(i).padStart(3, "0")}/${90 + (i % 6) * 5}`, name: `방염 품목 ${i}`, qty: i % 7 === 0 ? 0 : (i * 37) % 1500 + 1 }));
  const login = `<!doctype html><meta charset=utf-8><title>이카운트 로그인</title><body><div id=root></div><div id=pop></div>
<script>
var z=location.pathname.indexOf('erp_login')>=0;
var formHtml='<form id=f onsubmit="event.preventDefault(); go()"><input id=com_code placeholder="회사코드"><input id=id placeholder="아이디"><input id=passwd type=password placeholder="비밀번호"><input type=checkbox id=loginck><button id=save>로그인</button></form>';
var jsReady=${o.slowLoginJs ? "false" : "true"}; setTimeout(function(){ jsReady=true; }, 4000);
function go(){ if(!jsReady) return; if(document.getElementById('passwd').value==='pw1234' && document.getElementById('com_code').value==='123456'){ location.href='/ecount/Login/erp_login'; } else { location.href='/ecount/Login/erp_login?bad=1'; } }
if(!z){ document.getElementById('root').innerHTML=formHtml; }
else { setTimeout(function(){ document.getElementById('root').innerHTML=formHtml; if(location.search.indexOf('bad=1')>=0) return; ${o.country ? `setTimeout(function(){document.getElementById('pop').innerHTML='<div>알림</div><div>접속국가설정으로 인해 로그인할 수 없습니다.</div><div>회사 마스터에게 문의 바랍니다.</div><div>Self-Customizing &gt; 보안관리 &gt; 보안설정 &gt; 접속관리 &gt; 접속국가설정</div><button>닫기</button>';}, 1500);` : o.twofa ? "setTimeout(pop, 2500);" : "setTimeout(enter, 2000);"} }, 1500); }
// pwNotice: 들어가기 전에 「비밀번호 정기 변경 알림」 창 — 「다음에변경」을 눌러야 들어간다(「저장/확인」은 새 비밀번호가 있어야 함)
function enter(){ ${o.pwNotice ? "pwpop();" : "location.href='/ecount/ERP';"} }
function pwpop(){document.getElementById('pop').innerHTML='<div>비밀번호 정기 변경 및 관련정보 알림</div><div>본 시스템에서는 비밀번호를 3개월마다 변경하기를 권하고 있습니다.</div><input type=password placeholder="신규비밀번호"><input type=password placeholder="비밀번호확인"><button type=button onclick="fetch(\\'/ecount/pw-changed\\')">저장/확인</button><button type=button onclick="fetch(\\'/ecount/pw-later\\').then(function(){location.href=\\'/ecount/ERP\\'})">다음에변경</button><button type=button onclick="document.getElementById(\\'pop\\').innerHTML=\\'\\'">닫기</button>';}
function pop(){document.getElementById('pop').innerHTML='<div>추가 보안 인증</div><div class="wrapper-page-inform"><div class="page-inform-title">2단계 인증<div class="sub-text">ERP 로그인 보안설정에 따라 2단계 인증절차를 진행합니다.<br>아래 인증방식 중 하나를 선택해 주세요.</div></div><div class="page-inform-contents"><div class="wrapper-2fa" id=w2><div class="auth-method register-device"><div class="auth-method-title">모바일 기기등록</div></div><div><button type="button">전화상담 요청</button></div></div></div></div>';
 ${o.noSms ? "" : `setTimeout(function(){ document.getElementById('w2').insertAdjacentHTML('afterbegin','<div class="auth-method" onclick="alert(1)"><div class="auth-method-title">복구 Email 1</div><div class="auth-method-contents">(nj********@naver.com)</div></div><div class="auth-method" onclick="sms()"><div class="auth-method-title">SMS</div><div class="auth-method-contents">(010****3079)</div></div>'); }, ${o.smsDelay});`}}
function sms(){fetch('/ecount/sms-sent');document.getElementById('pop').innerHTML='<div>추가 보안 인증</div><div class="email-verify"><div class="verifiy-title">인증 완료하기</div><div class="verifiy-sub-title">010****3079 에서 확인한 인증코드를 입력해 주세요.</div><div id=boxes>'+[0,1,2,3,4,5].map(function(){return '<input type=text class="form-control" inputmode=numeric autocomplete=one-time-code maxlength=1 oninput="if(this.value&&this.nextElementSibling)this.nextElementSibling.focus()">'}).join('')+'</div><button type=button class="btn btn-primary" onclick="chk()">인증번호확인</button><div>승인 유효시간</div><div>04:57</div><div class="auth-method-waiting-retry"><span>재전송</span></div><div id=msg></div><button type="button">전화상담 요청</button></div>';}
function chk(){var c=[].map.call(document.querySelectorAll('#boxes input'),function(e){return e.value}).join(''); fetch('/ecount/code-tried?c='+c); if(c==='654321'){enter();}else{document.getElementById('msg').textContent='인증번호가 일치하지 않습니다.';}}
</script>`;
  const erp = (show) => `<!doctype html><meta charset=utf-8><title>ECOUNT ERP</title><body><div id=home></div>
<script>${show ? `setTimeout(function(){document.getElementById('home').innerHTML='<input placeholder="메뉴검색" id=inputFavMSearch oninput="ms(this.value)" onkeydown="if(event.key===\\'Enter\\'&&!${o.menuTreeOnly})${o.enterWrong ? "salesList()" : "stock()"}"><ul id=ml></ul><div id=topm><button onclick="topMenu()">재고 I</button> <button>회계 I</button></div><div id=leftm></div>${o.widgetDecoy ? `<div class="wrapper-widget-list"><div>My위젯선택</div><div class="widget-list-body"><ul><li ep-type="14">재고</li><li ep-type="14" prg-id="E040701" onclick="0">재고현황</li><li ep-type="14">판매현황</li></ul></div></div>` : ""}<div>이카운트 시작하기</div><a href="#" onclick="event.preventDefault(); show()">판매조회</a>${o.items ? ` <a href="#" onclick="event.preventDefault(); rep()">판매현황</a>` : ""}${o.noStockLink ? "" : ` <a href="#" onclick="event.preventDefault(); stock()">재고현황</a>`}${o.stockCovered ? `<div style="position:fixed;inset:0;z-index:9"></div>` : ""}';}, ${o.homeDelay});` : ""}
var menuLoaded=false;
function salesList(){document.body.insertAdjacentHTML('beforeend','<h2>판매현황</h2>');}
function topMenu(){document.getElementById('leftm').innerHTML='<div>영업관리</div><ul><li>판매조회</li><li>판매현황</li></ul><div onclick="grp()">출력물</div><ul id=out style="display:none"><li onclick="stock()">재고현황</li><li>창고별재고현황</li></ul>';}
function grp(){document.getElementById('out').style.display='block';}
function ms(v){if(!menuLoaded){menuLoaded=true;fetch('/ecount/ec5/api/app.setup/action/menu_setting/GetNavigationSearchMenuAction').then(r=>r.text());}
if(${o.searchEnterOnly}||${o.menuTreeOnly})return;setTimeout(function(){document.getElementById('ml').innerHTML=v.indexOf('재고현황')>=0?'<li><ul class="ui-autocomplete ui-front ui-menu ui-widget ui-widget-content"><li class="ui-menu-item"><a id="ui-id-103MENUTREE_000212" class="ui-corner-all" onclick="stock()">재고현황</a></li><li class="ui-menu-item"><a class="ui-corner-all">창고별재고현황</a></li></ul></li>':'';},1500);}
function stock(){document.body.insertAdjacentHTML('beforeend','<h2>재고현황</h2><div id=sg></div>'); fetch('/ecount/ECAPI/SVC/ESZ/Inventory/GetListInventoryBalanceStatus',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({Request:{Data:{BASE_DATE:'${TODAY.replace(/-/g, "")}',PROD_CD:'',WH_CD:'',ZERO_FLAG:'N',PAGE_SIZE:50,PAGE_CURRENT:1}}})}).then(r=>r.text()).then(function(t){document.getElementById('sg').textContent=t.length+'자';});}
function show(){document.body.insertAdjacentHTML('beforeend','<h2>판매조회</h2><div>2026/10/18 ~ 2026/12/17</div><button id=b onclick=go()>검색(F8)</button><div id=g></div>'); go();}
function rep(){document.body.insertAdjacentHTML('beforeend','<h2>판매현황</h2><div id=rp></div>');setTimeout(function(){document.getElementById('rp').innerHTML='<button>라인별</button><button onclick="repgo()">검색(F8)</button><div id=rt></div>';},7000);}
function repgo(){${o.tableFirst ? `document.getElementById('rt').innerHTML='<table><tr><th>일자-No.</th><th>품목명(규격)</th><th>수량</th><th>단가</th><th>공급가액</th><th>부가세</th><th>합계</th><th>거래처명</th></tr><tr><td>2026/12/01 -1</td><td>가짜 원단</td><td>2</td><td>66,667</td><td>100,000</td><td>10,000</td><td>110,000</td><td>가짜</td></tr></table>';` : ""}fetch('/ecount/ec56/api/v56app/action/page_report?p='+Math.random(),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({q:{from:'${TODAY.slice(0, 7).replace("-", "")}01',to:'${TODAY.replace(/-/g, "")}'}})}).then(r=>r.json()).then(j=>{if(j.table)document.getElementById('rt').innerHTML=j.table;});}
function openSlip(d,n,h){fetch('/ecount/ec56/api/v56app/action/page',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({p:{trx_dt:d,trx_no:n,sid:h},param:JSON.stringify({k:d+'-'+n})})}).then(r=>r.text()).then(t=>{document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;background:#fff">판매입력(수정)<input autofocus><button onclick="fetch(\\'/ecount/slip-save\\',{method:\\'POST\\'})">저장(F8)</button></div>');});}
function links(){fetch('/ecount/fake-links').then(r=>r.text()).then(t=>{document.getElementById('g').innerHTML=t;});}
function go(){${o.items ? "setTimeout(links,1500);" : ""}fetch('/ecount/ECAPI/SVC/Common/SlipTransfer/GetListXFormSlipCommon?ec_req_sid=X',{method:'POST',headers:{'Content-Type':'application/json','X-Ec':'1'},body:JSON.stringify({Request:{Data:{BASE_DATE_FROM:'20261018',BASE_DATE_TO:'20261217',PAGE_SIZE:26,PAGE_CURRENT:1,FORM_TYPE:'SR030',WRITE_DATE_SELECT:'N',WRITE_DATE_DATECHK:0,WRITE_DATE_FROM:'',WRITE_DATE_TO:''}}})}).then(r=>r.json()).then(j=>{document.getElementById('g').textContent=j.Data.TotalCount+'건'})}
</script>`;
  const body = (q) => new Promise((res) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => res(b)); });
  const json = (s, v) => { s.setHeader("content-type", "application/json"); s.end(JSON.stringify(v)); };
  const server = http.createServer(async (q, s) => {
    const u = q.url;
    if (u.startsWith("/ecount/Login")) { s.setHeader("content-type", "text/html; charset=utf-8"); return s.end(login); }
    if (u.startsWith("/ecount/ERP")) { st.homeLoads++; s.setHeader("content-type", "text/html; charset=utf-8"); return s.end(erp(!(o.homeBlankOnce && st.homeLoads === 1))); }
    if (u.startsWith("/ecount/ECAPI/SVC/Common/SlipTransfer/GetListXFormSlipCommon")) {
      const r = JSON.parse(await body(q)).Request.Data; const f = r.BASE_DATE_FROM, t = r.BASE_DATE_TO;
      const wf = !o.noWriteFilter && r.WRITE_DATE_SELECT === "Y" ? String(r.WRITE_DATE_FROM).replace(/-/g, "") : "";
      const ds = (x) => x["SELL.IO_DATE_NO"].slice(0, 10).replace(/\//g, "");
      const hit = ALL.filter((x) => ds(x) >= f && ds(x) <= t && (!wf || x._cd.replace(/-/g, "") === wf)).sort((a, b) => b["SELL.IO_DATE_NO"].localeCompare(a["SELL.IO_DATE_NO"]));
      const size = Math.min(r.PAGE_SIZE, 200), pg = r.PAGE_CURRENT;
      if (o.cap && hit.length > o.cap) hit.length = o.cap + 1;   // 실제: 5,000장까지만 주고 전체 건수도 5001 로만 알려 준다
      return json(s, { Data: { TotalCount: hit.length, Data: hit.slice((pg - 1) * size, Math.min(pg * size, o.cap || 1e9)).map(({ _cd, ...x }) => x) }, Status: "200" });
    }
    if (u.startsWith("/ecount/ECAPI/SVC/ESZ/Inventory/GetListInventoryBalanceStatus")) {
      const r = JSON.parse(await body(q)).Request.Data; st.ev.push(`stock-list ${r.PAGE_SIZE}/${r.PAGE_CURRENT}/${r.ZERO_FLAG}`); st.ev.push(`stock-base ${r.BASE_DATE}`);
      let hit = STOCK.filter((x) => r.ZERO_FLAG === "Y" || x.qty !== 0).map((x) => ({ "INV.PROD_CD": x.code, "INV.PROD_DES": x.name, "INV.SIZE_DES": "", "INV.BAL_QTY": x.qty.toLocaleString("en-US"), "INV.UNIT": "EA" }));
      if (o.stockDup) hit.splice(3, 0, { ...hit[3] });
      const size = Math.min(r.PAGE_SIZE, 100), pg = r.PAGE_CURRENT, last = pg * size >= hit.length;
      const list = hit.slice((pg - 1) * size, pg * size).concat(last ? [{ "INV.PROD_CD": "", "INV.PROD_DES": "합계", "INV.BAL_QTY": "99,999" }] : []);
      s.setHeader("content-type", "text/plain; charset=utf-8");
      return s.end(Buffer.from(JSON.stringify({ Data: { TotalCount: hit.length, Data: list }, Status: "200" })).toString("base64"));
    }
    if (u.startsWith("/ecount/ec5/api/app.setup/action/menu_setting/GetNavigationSearchMenuAction") && !o.noMenuData) {   // 실제처럼 「__$KeyPack」 모양
      const dict = { "00": "menu_info", "01": "sid", "02": "label", "03": "parent_sid", "04": "is_menu", "05": "prg_id", "06": "url", "0A": "MENUTREE_000004", "0B": "MENUTREE_000035", "0C": "MENUTREE_000222", "0D": "MENUTREE_000030" };
      const body = { "00": { "0A": { "01": "0A", "02": "재고 I" }, "0D": { "01": "0D", "02": "영업관리", "03": "0A" }, "0B": { "01": "0B", "02": "출력물", "03": "0A" }, "0C": { "01": "0C", "02": "재고현황", "03": "0B", "04": true, "05": "E040701", "06": "/ECERP/SVC/ESZ/ESZ001R" } } };
      s.setHeader("content-type", "application/keypack"); return s.end(JSON.stringify({ Status: 200, Data: ["__$KeyPack", dict, body] }));
    }
    const near = () => ALL.filter((x) => x["SELL.IO_DATE_NO"].slice(0, 10).replace(/\//g, "-") <= "2026-12-17").slice(-12).reverse();
    if (u === "/ecount/fake-links") return s.end(near().map((x) => { const y = itemsOf(x)[0]; return `<a href="#" onclick="event.preventDefault();openSlip('${y.dt}',${y.no},'${x.HID}')">${x["SELL.IO_DATE_NO"]}</a><br>`; }).join(""));
    if (u.startsWith("/ecount/slip-save")) { st.ev.push("SAVE"); return s.end("ok"); }
    if (u.startsWith("/ecount/ec56/api/v56app/action/page_report")) {
      const { q: r } = JSON.parse(await body(q)); if (o.tableFirst) await new Promise((k) => setTimeout(k, 4000)); st.ev.push(`report ${r.from}~${r.to}`);
      if (o.onceOnly) { st.used = st.used || new Set(); if (st.used.has(u)) return json(s, { Status: 400, Error: "만료된 요청" }); st.used.add(u); }   // 같은 주소로 다시 보내면 거절
      const L = ALL.flatMap(itemsOf).filter((y) => y.dt >= r.from && y.dt <= r.to);
      if (o.items === "slip") return json(s, { Status: 200, Data: { msg: "없음" } });
      if (o.items === "dom") return json(s, { table: `<table><tr><th>일자-No.</th><th>품목명(규격)</th><th>수량</th><th>단가</th><th>공급가액</th><th>부가세</th><th>합계</th><th>거래처명</th></tr>${L.map((y) => `<tr><td>${y.dt.slice(0, 4)}/${y.dt.slice(4, 6)}/${y.dt.slice(6)} -${y.no}</td><td>${y.nm} [${y.sp}]</td><td>${y.qty}</td><td></td><td>${y.sup.toLocaleString()}</td><td>${y.vat.toLocaleString()}</td><td></td><td>${y.c}</td></tr>`).join("")}<tr><td colspan=8>총합계</td></tr></table>` });
      const N = (v) => `∬N:${Number(v).toFixed(10)}∬`;   // 실제 응답 모양(2026-12-22)
      return json(s, { Status: 200, Data: { total_count: L.length, data: (o.repCap ? L.slice(0, o.repCap) : L).map((y) => ({ inv_s$data_dt_first: y.dt, inv_s$data_no_first: y.no, inv_m$prod_spec_nm: y.sp ? `${y.nm} [${y.sp}]` : y.nm, inv_m$qty: N(y.qty), inv_m$supply_amt: N(y.sup), inv_m$vat_amt: N(y.vat), inv_m$amt: N(y.sup + y.vat), inv_s$cust_nm: y.c, inv_m$data_dt: y.dt, inv_m$data_no: y.no, inv_s$data_dt: y.dt, inv_s$data_no: y.no })) } });
    }
    if (u.startsWith("/ecount/ec56/api/v56app/action/page")) {
      const r = JSON.parse(await body(q)); const x = ALL.find((y) => y.HID === r.p.sid); const y = itemsOf(x);
      if (y[0].dt !== r.p.trx_dt || y[0].no !== r.p.trx_no || JSON.parse(r.param).k !== `${r.p.trx_dt}-${r.p.trx_no}`) return json(s, { Status: 500 });
      st.ev.push("slip"); return json(s, { Data: { master: { inv_s$data_dt: y[0].dt, inv_s$data_no: y[0].no }, details: y.map((z) => ({ inv_m$prod: { sid: "x", code: z.cd, name: z.nm }, inv_m$prod_nm: z.nm, inv_m$spec_nm_qty: z.sp, inv_m$qty: z.qty, inv_m$apply_price_amt: 0, inv_m$supply_amt: z.sup, inv_m$vat_amt: z.vat, inv_m$amt: z.sup + z.vat })) } });
    }
    if (u.startsWith("/ecount/sms-") || u.startsWith("/ecount/code-tried") || u.startsWith("/ecount/pw-")) { st.ev.push(u.slice(8)); return s.end("ok"); }
    if (u === "/api/ecount/websales/auth") {
      if (q.method === "POST") { const b = await body(q); st.needs++; st.polls = 0; st.ev.push(`need ${b}`); return json(s, { ok: true }); }
      st.polls++; if (o.noCode || st.polls < 2 || st.needs === 0) return json(s, { wait: true, alsoStock: o.alsoStock });
      return json(s, { code: o.codes[Math.min(st.needs, o.codes.length) - 1], alsoStock: o.alsoStock });
    }
    if (u === "/api/ecount/websales/pending") return json(s, { pending: false });
    if (u === "/api/ecount/websales/push") { const b = JSON.parse(await body(q)); if (b.mode === "itemspart" && b.items && b.items.ask) { st.ev.push("ask"); return json(s, o.need ? { ok: true, need: 1, from: o.need[0], to: o.need[1] } : { ok: true, need: 0 }); } if (b.mode === "itemspart" && b.late) { st.ev.push("late"); st.push = { ...st.push, items: b.items, itemsErr: b.itemsErr, steps: b.steps }; return json(s, { ok: true, saved: true }); } if (b.mode === "itemspart") { (st.parts = st.parts || []).push(b.items); return json(s, { ok: true, items: { ok: true, slips: b.items.slips.length, lines: b.items.rows.length, bad: 0, of: b.items.slips.length } }); } st.push = b; st.ev.push(`main${b.later ? " later" : ""}`); return json(s, { ok: true, saved: true, ...(o.oldServer ? {} : { logAt: 1 }) }); }
    s.statusCode = 404; s.end("no");
  });
  return new Promise((res) => server.listen(o.port, "127.0.0.1", () => res({ st, ALL, STOCK, TODAY, close: () => new Promise((r) => server.close(r)) })));
}
