// On-device reader for Google Health screenshots: turns OCR words (with boxes) into
// {date, fields, workouts, text}. No network. Shared by the page and the tests.
(function(G){
const MON={jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,sept:8,oct:9,nov:10,dec:11};
const WTYPES=/(strength training|weight ?lifting|weights|outdoor run|treadmill|running|run|walking|walk|hiking|hike|outdoor bike|biking|cycling|spinning|swimming|swim|elliptical|hiit|yoga|pilates|rowing|stairclimber|circuit training|dancing|boxing|martial arts|sport|workout|exercise)\b/i;
const pad=n=>String(n).padStart(2,"0");
const ds=d=>d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate());

// Fix the usual OCR slips in this app's text.
function norm(s){
  return s.replace(/[«»•·*~®©¥¢§]/g," ")
    .replace(/(\d)\s*[oO0]\s*f\s*(\d)/g,"$1 of $2")    // 50f5, 6of4 -> 5 of 5, 6 of 4
    .replace(/\b(\d+)of(\d+)\b/g,"$1 of $2")
    .replace(/\s+/g," ").trim();
}
// "1h 38m", "2h", "51 min", "1 hour 10 minutes" -> minutes
function dur(s){
  const m=s.match(/(?:(\d{1,2})\s*(?:h|hr|hrs|hour|hours)\b\.?)?\s*(?:(\d{1,3})\s*(?:m|min|mins|minutes?)\b)?/i);
  if(!m||(m[1]==null&&m[2]==null))return null;
  return (+m[1]||0)*60+(+m[2]||0);
}
function findDur(s){
  const re=/(\d{1,2})\s*h\b\s*(?:(\d{1,2})\s*m\b)?|(\d{1,3})\s*(?:min|m)\b/gi;let m;
  while((m=re.exec(s))){const v=m[1]!=null?(+m[1])*60+(+m[2]||0):+m[3];if(v>=0)return {v,i:m.index,len:m[0].length}}
  return null;
}
// clock text, tolerant of a lost colon: "851AM" -> 8:51 AM
function times(s){const out=[];let m;const re=/\b(\d{1,2})[:.;,]?\s?(\d{2})\s*([AaPp])\.?\s*[Mm]\b|\b(\d{3,5})\s*([AaPp])\.?\s*[Mm]\b/g;
  while((m=re.exec(s))){let h,mi,ap;
    if(m[1]!=null){h=+m[1];mi=+m[2];ap=m[3]}
    else{const d=m[4];ap=m[5];
      if(d.length===3){h=+d[0];mi=+d.slice(1)}
      else if(d.length===4){h=+d.slice(0,2);mi=+d.slice(2);if(h>12||h<1){h=+d[0];mi=+d.slice(2)}}
      else{h=+d.slice(0,2);mi=+d.slice(3)}}           // 10112 -> 10:12 (colon read as 1)
    if(h<1||h>12||mi>59)continue;out.push({t:h+":"+pad(mi)+" "+ap.toUpperCase()+"M",i:m.index,len:m[0].length})}
  return out}
const NUM=s=>{const m=s.match(/\d[\d,]*(?:\.\d+)?/);return m?parseFloat(m[0].replace(/,/g,"")):null};

// Words -> rows -> phrases (tile-aware: a wide gap splits a row into separate phrases)
function phrases(words,W,H){
  const ws=words.filter(w=>w.t&&w.t.trim()&&w.b[3]>w.b[1]).map(w=>({t:w.t.trim(),c:w.c,x0:w.b[0],y0:w.b[1],x1:w.b[2],y1:w.b[3],h:w.b[3]-w.b[1]}));
  ws.sort((a,b)=>(a.y0+a.y1)-(b.y0+b.y1));
  const rows=[];
  for(const w of ws){const cy=(w.y0+w.y1)/2;
    let r=rows.find(r=>cy>r.y0&&cy<r.y1&&Math.abs(r.h-w.h)<Math.max(r.h,w.h)*.7);
    if(!r){r={y0:w.y0,y1:w.y1,h:w.h,ws:[]};rows.push(r)}
    r.ws.push(w);r.y0=Math.min(r.y0,w.y0);r.y1=Math.max(r.y1,w.y1)}
  rows.sort((a,b)=>a.y0-b.y0);
  const out=[];
  rows.forEach((r,ri)=>{r.ws.sort((a,b)=>a.x0-b.x0);let cur=null;
    const hs=r.ws.map(w=>w.h).sort((a,b)=>a-b),hm=hs[hs.length>>1]||10;
    for(const w of r.ws){
      if(cur&&w.x0-cur.x1<hm*1.6){cur.ws.push(w);cur.x1=Math.max(cur.x1,w.x1);cur.y0=Math.min(cur.y0,w.y0);cur.y1=Math.max(cur.y1,w.y1)}
      else{cur={ws:[w],x0:w.x0,x1:w.x1,y0:w.y0,y1:w.y1,row:ri};out.push(cur)}}
  });
  for(const p of out){p.raw=p.ws.map(w=>w.t).join(" ");p.t=norm(p.raw);p.h=p.y1-p.y0;p.conf=p.ws.reduce((a,w)=>a+w.c,0)/p.ws.length}
  return out.filter(p=>/[A-Za-z0-9]{2}|\d/.test(p.t)&&!(p.y1<H*.035));
}
// phrases below p in the same column, nearest first
function below(P,p,maxRows){
  const lim=p.y1+(p.y1-p.y0)*(maxRows||3.2);
  return P.filter(q=>q!==p&&q.y0>=p.y0+(p.y1-p.y0)*.6&&q.y0<lim&&Math.min(q.x1,p.x1)-Math.max(q.x0,p.x0)>-Math.min(40,(p.y1-p.y0)))
    .sort((a,b)=>a.y0-b.y0||Math.abs(a.x0-p.x0)-Math.abs(b.x0-p.x0));
}
function above(P,p,maxRows){
  const lim=p.y0-(p.y1-p.y0)*(maxRows||3.2);
  return P.filter(q=>q!==p&&q.y1<=p.y0+(p.y1-p.y0)*.4&&q.y1>lim&&Math.min(q.x1,p.x1)-Math.max(q.x0,p.x0)>-Math.min(40,(p.y1-p.y0)))
    .sort((a,b)=>b.y1-a.y1);
}
// a phrase to the right on the same row (for "Sleep score   Sleep duration" style rows read as one)
function dateIn(s,ref){
  const t=s.replace(/(\d)([A-Za-z])/g,"$1 $2").replace(/([A-Za-z])(\d)/g,"$1 $2");
  let m=t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s*(\d{1,2})\b/i);
  if(m){const mo=MON[m[1].toLowerCase()],d=+m[2];if(d>=1&&d<=31){let y=ref.getFullYear();const c=new Date(y,mo,d);if(c-ref>40*864e5)y--;return {date:ds(new Date(y,mo,d)),kind:/\b(mon|tue|wed|thu|fri|sat|sun)/i.test(t)?"wd":"md"}}}
  m=t.match(/\b(today|yesterday)\b/i);
  if(m){const d=new Date(ref);if(/yes/i.test(m[1]))d.setDate(d.getDate()-1);return {date:ds(d),kind:"rel"}}
  return null;
}
const SQ=/^(excellent|good|fair|poor)\b/i;

function parseHealth(words,W,H,opt){
  opt=opt||{};const ref=opt.ref instanceof Date?opt.ref:new Date();const fallback=opt.fallback||ds(ref);
  const P=phrases(words,W,H);
  const F={},why={};const set=(k,v,src)=>{if(v==null||(typeof v==="number"&&isNaN(v))||k in F)return;F[k]=v;why[k]=src};
  const navY=(()=>{const n=P.find(p=>/\btoday\b.*\bfitness\b|\bfitness\b.*\bsleep\b.*\bhealth\b/i.test(p.t)||(/^fitness$/i.test(p.t)&&p.y0>H*.85));return n?n.y0-4:H})();
  const Q=P.filter(p=>p.y0<navY);
  const lbl=re=>Q.filter(p=>re.test(p.t));
  // value right after the label in the same phrase, else first match below in the column
  function near(p,re,rest){const after=rest!=null?rest:p.t.replace(/^.*?(sleep score|sleep duration|total awake|restlessness|restless|rem|light|deep)\b/i,"");
    const m=after.match(re);if(m)return m;
    for(const q of below(Q,p)){const m2=q.t.match(re);if(m2)return m2}
    return null}
  // ---- sleep detail page
  for(const [k,re] of [["awakeMin",/^total awake\b|^awake\b/i],["restlessMin",/^restless(ness)?\b/i],["remMin",/^rem\b/i],["lightMin",/^light\b(?!\s*-?\s*\+?\s*moderate)/i],["deepMin",/^deep\b/i]]){
    for(const p of lbl(re)){const rest=p.t.replace(re,"");const d=findDur(rest);if(d&&rest.slice(0,d.i).replace(/[^A-Za-z]/g,"").length<3){set(k,d.v,p.t);break}}
  }
  for(const p of lbl(/sleep score/i)){
    const both=/sleep duration/i.test(p.t);const bl=below(Q,p,3.5);
    for(const q of bl){const m=q.t.match(/^(\d{1,3})\b(.*)$/);if(m&&+m[1]<=100){set("sleepScore",+m[1],p.t+" / "+q.t);if(both){const d=findDur(m[2]);if(d)set("sleepMin",d.v,"Sleep duration / "+q.t)}break}}
  }
  for(const p of lbl(/^sleep duration/i)){for(const q of below(Q,p,3.5)){const d=findDur(q.t);if(d&&d.v>30){set("sleepMin",d.v,p.t+" / "+q.t);break}}}
  // sleep chart axis: the row with 2+ clock times; first = fell asleep, last = woke up
  {const rows={};for(const p of Q){(rows[p.row]=rows[p.row]||[]).push(p)}
   let best=null;for(const r of Object.values(rows)){const s=r.sort((a,b)=>a.x0-b.x0).map(p=>p.t).join(" ");const ts=times(s);if(ts.length>=2&&!/[a-z]{3,}/i.test(s.replace(/\b[AP]M\b/gi,""))&&(!best||ts.length>best.length))best=ts}
   if(best&&("sleepScore" in F||"sleepMin" in F||"deepMin" in F)){set("sleepStart",best[0].t,"the times under the sleep chart");set("sleepEnd",best[best.length-1].t,"the times under the sleep chart")}}
  // ---- dashboard tiles
  const tile=(re,k,test,conv)=>{for(const p of lbl(re)){
    const own=p.t.replace(re,"").trim();if(own&&test(own)){set(k,conv(own),p.t);return}
    for(const q of below(Q,p,2.6)){if(test(q.t)){set(k,conv(q.t),p.t+" / "+q.t);return}}}};
  tile(/^steps$/i,"steps",s=>/^\d{1,3}(,\d{3})+$|^\d{1,6}$/.test(s.replace(/^[^\d]+/,"")),s=>NUM(s));
  tile(/^readiness$/i,"readiness",s=>/^\D{0,3}\d{1,3}$/.test(s)&&NUM(s)<=100,s=>NUM(s));
  tile(/^cal(ories)?\.? burned$/i,"calories",s=>/^\D{0,3}\d[\d,]*$/.test(s),s=>NUM(s));
  tile(/^heart rate$/i,"heartRate",s=>/\d+\s*bpm/i.test(s),s=>NUM(s));
  tile(/^distance$/i,"distanceMi",s=>/\d(\.\d+)?\s*(mi|km)\b/i.test(s)&&/\./.test(s),s=>{const v=NUM(s.replace(/^[^\d]+/,""));return /km/i.test(s)?Math.round(v*.621*100)/100:v});
  for(const p of lbl(/^weekly cardio$/i)){let pct=null;
    for(const q of below(Q,p,4)){const pm=q.t.match(/^\D{0,2}(\d{1,3})\s*%$/);if(pm&&pct==null)pct=+pm[1];
      const m=q.t.match(/(\d[\d,]*)\s+of\s+(\d[\d,]*)/);if(m){const dn=NUM(m[1]),gl=NUM(m[2]);
        // the tile also shows the percent; if the two disagree, one digit was misread, so keep only the goal
        if(pct==null||!gl||Math.abs(dn/gl*100-pct)<=1.5)set("cardioDone",dn,p.t+" / "+q.t+(pct!=null?" ("+pct+"%)":""));
        set("cardioGoal",gl,p.t+" / "+q.t);break}}}
  for(const p of lbl(/^exercise days$/i)){for(const q of below(Q,p,2.6)){const m=q.t.match(/^\D{0,2}(\d)\s+of\s+(\d)$/);if(m){set("exDays",+m[1],p.t+" / "+q.t);set("exGoal",+m[2],p.t+" / "+q.t);break}}}
  for(const p of lbl(/vitals in range/i)){for(const q of above(Q,p,2.6)){const m=q.t.match(/(\d{1,2})\s+of\s+(\d{1,2})/);if(m){set("vitalsOk",+m[1],q.t+" / "+p.t);set("vitalsTotal",+m[2],q.t+" / "+p.t);break}}}
  for(const p of lbl(/^(in|above|below) range$/i)){for(const q of above(Q,p,2.6)){const m=q.t.match(/^\D{0,3}(\d{2,3})\s*bpm$/i);if(m){set("restingHr",+m[1],q.t+" / "+p.t);break}}}
  // dashboard sleep tile: "7h 49m" with "79 • Fair" under it
  for(const p of Q.filter(p=>/^\d{1,3}\s*[^A-Za-z0-9]{0,3}\s*(excellent|good|fair|poor)\b/i.test(p.t))){
    for(const q of above(Q,p,2.4)){const d=findDur(q.t);if(d&&/^\D{0,3}\d{1,2}\s*h/.test(q.t)){set("sleepMin",d.v,q.t+" / "+p.t);set("sleepScore",+p.t.match(/^\d+/)[0],q.t+" / "+p.t);break}}}
  // ---- dates
  const dated=Q.map(p=>({p,d:dateIn(p.t,ref)})).filter(x=>x.d);
  const top=dated.filter(x=>x.p.y0<H*.4).sort((a,b)=>a.p.y0-b.p.y0)[0];
  let date=top?top.d.date:fallback,dateWhy=top?top.p.t:"no date on screen";
  // ---- workouts: a type name with "start time - duration" just under it
  const workouts=[];
  for(const p of Q){const m=p.t.match(WTYPES);if(!m||p.t.replace(m[0],"").replace(/[^A-Za-z]/g,"").length>4)continue;
    const bl=below(Q,p,2.4);let st=null;
    for(const q of bl){const ts=times(q.t);if(ts.length){const d=findDur(q.t.slice(ts[0].i+ts[0].len));if(d&&d.v>0){st={start:ts[0].t,durMin:d.v,line:q.t};break}}}
    if(!st)continue;
    let wd=null,wdWhy="";for(const q of above(Q,p,3.5)){const d=dateIn(q.t,ref);if(d){wd=d.date;wdWhy=q.t;break}}
    const type=m[0].replace(/\b\w/g,c=>c.toUpperCase()).replace(/ (\w)/g,(a,c)=>" "+c.toLowerCase());
    const w={type,start:st.start,durMin:st.durMin,note:"",date:wd||date,dateWhy:wdWhy};
    // average heart rate: "72 bpm (avg)" below
    for(const q of below(Q,p,8)){const h=q.t.match(/^\D{0,3}(\d{2,3})\s*bpm\s*\(?\s*avg/i);if(h){w.avgHr=+h[1];break}}
    {const st0=Q.filter(q=>q.y0>p.y0&&/^you (spent|didn.?t)/i.test(q.t)).sort((x,y)=>x.y0-y.y0)[0];
     if(st0){const seq=[st0];let last=st0;
       for(const q of Q.filter(q=>q.y0>st0.y0).sort((x,y)=>x.y0-y.y0)){if(q.y0-last.y1>last.h*1.6||!/[a-z]{3}/i.test(q.t)||seq.length>=5)break;seq.push(q);last=q}
       let n=seq.map(q=>q.t).join(" ").replace(/zong\b/gi,"zone");const e=n.search(/zones?\.?(?!.*zones?)/i);
       if(e>0)n=n.slice(0,e)+n.slice(e).match(/^zones?/i)[0]+".";w.note=n.replace(/(zones?)\s+(You)/g,"$1. $2").replace(/\s+/g," ").slice(0,200)}}
    workouts.push(w)}
  const sleepish=["sleepScore","sleepMin","deepMin","remMin"].some(k=>k in F);
  if(workouts.length&&(!top||!sleepish&&!("steps" in F)&&top.d.kind==="rel")){date=workouts[0].date;dateWhy=workouts[0].dateWhy||dateWhy}
  // ---- readable text, row by row
  const rowsT={};for(const p of Q){if(p.conf<45&&!/\d/.test(p.t))continue;(rowsT[p.row]=rowsT[p.row]||[]).push(p)}
  const text=Object.keys(rowsT).map(Number).sort((a,b)=>a-b).map(r=>rowsT[r].sort((a,b)=>a.x0-b.x0).map(p=>p.t).join("   ")).filter(s=>/[A-Za-z]{3}|\d/.test(s)).join("\n");
  return {date,dateWhy,fields:F,why,workouts,text};
}
// Two OCR passes of the same screenshot: a (sparse layout) wins, b fills gaps.
function mergeParsed(a,b){if(!b)return a;if(!a)return b;
  const F=Object.assign({},b.fields,a.fields),why=Object.assign({},b.why,a.why);
  const nd=a.dateWhy==="no date on screen";
  return {date:nd?b.date:a.date,dateWhy:nd?b.dateWhy:a.dateWhy,fields:F,why,workouts:a.workouts.length?a.workouts.map((w,i)=>Object.assign({},b.workouts[i]||{},w)):b.workouts,text:a.text.length>=b.text.length*.8?a.text:b.text}}
G.HVOCR={parseHealth,mergeParsed,norm,dur,times,dateIn,phrases};
})(typeof window!=="undefined"?window:globalThis);
