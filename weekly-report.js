const nodemailer = require('nodemailer');

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const GMAIL_USER        = process.env.GMAIL_USER;
const GMAIL_PASS        = process.env.GMAIL_APP_PASSWORD;
const RECIPIENT         = process.env.RECIPIENT_EMAIL || 'weston@hellosugar.salon';

// ─── Date helpers ────────────────────────────────────────────────────────────
function getWeekRange(offsetWeeks = 1) {
  const now = new Date();
  const dow = now.getDay();
  const daysToMonday = dow === 0 ? 6 : dow - 1;
  const thisMonday = new Date(now);
  thisMonday.setDate(now.getDate() - daysToMonday);
  thisMonday.setHours(0,0,0,0);

  const weekStart = new Date(thisMonday);
  weekStart.setDate(thisMonday.getDate() - offsetWeeks * 7);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);

  const fmt = d => d.toISOString().split('T')[0];
  const fmtHuman = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return {
    start:      fmt(weekStart),
    end:        fmt(weekEnd),
    startHuman: fmtHuman(weekStart),
    endHuman:   fmtHuman(weekEnd),
  };
}

// ─── Call Claude API with BigQuery MCP ───────────────────────────────────────
async function queryViaClaudeAndBigQuery(week, prevWeek) {
  const locList = [
    'MA Boston | Government Center 131',
    'MA Medford | Central 144',
    'MA Watertown | Central 117',
    'MO Kansas City | Crossroads 039',
    'KS Overland Park | Oak Park 028',
  ].map(l => `'${l}'`).join(',');

  const currentSql = `
    SELECT
      location_name,
      staff_name,
      SUM(CAST(appointments AS FLOAT64)) AS appts,
      SUM(CAST(non_laser_prospects AS FLOAT64)) AS prospects,
      SUM(CAST(non_laser_new_members AS FLOAT64)) AS new_members,
      SUM(CAST(total_appointments AS FLOAT64)) AS total_appts,
      SUM(CAST(appointment_prebook AS FLOAT64)) AS prebooks,
      SUM(CAST(total_non_member_appointments AS FLOAT64)) AS nm_appts,
      SUM(CAST(prebook_non_member AS FLOAT64)) AS nm_prebooks
    FROM \`even-affinity-388602.snowflake_data.vw_mcr_data_agg_raw\`
    WHERE location_name IN (${locList})
      AND STAFF_NAME NOT LIKE 'Training%'
      AND appointment_date BETWEEN '${week.start}' AND '${week.end}'
    GROUP BY location_name, staff_name
    ORDER BY location_name, staff_name
  `;

  const prevSql = `
    SELECT
      location_name,
      SUM(CAST(non_laser_prospects AS FLOAT64)) AS prospects,
      SUM(CAST(non_laser_new_members AS FLOAT64)) AS new_members,
      SUM(CAST(total_appointments AS FLOAT64)) AS total_appts,
      SUM(CAST(appointment_prebook AS FLOAT64)) AS prebooks,
      SUM(CAST(total_non_member_appointments AS FLOAT64)) AS nm_appts,
      SUM(CAST(prebook_non_member AS FLOAT64)) AS nm_prebooks
    FROM \`even-affinity-388602.snowflake_data.vw_mcr_data_agg_raw\`
    WHERE location_name IN (${locList})
      AND STAFF_NAME NOT LIKE 'Training%'
      AND appointment_date BETWEEN '${prevWeek.start}' AND '${prevWeek.end}'
    GROUP BY location_name
  `;

  const prompt = `You have access to BigQuery via the MCP tool. Run these two SQL queries against project even-affinity-388602 and return ONLY a JSON object with two keys: "current" (array of rows from query 1) and "prev" (array of rows from query 2). No explanation, no markdown, just raw JSON.

Query 1 (current week ${week.start} to ${week.end}):
${currentSql}

Query 2 (prior week ${prevWeek.start} to ${prevWeek.end}):
${prevSql}`;

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'mcp-client-2025-04-04',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 8000,
      mcp_servers: [{
        type: 'url',
        url: 'https://bigquery.googleapis.com/mcp',
        name: 'bigquery-mcp',
        authorization_token: process.env.GOOGLE_ACCESS_TOKEN,
      }],
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  const data = await response.json();
  if (data.error) throw new Error(`Claude API error: ${JSON.stringify(data.error)}`);

  const text = data.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const clean = text.replace(/```json|```/g, '').trim();
  return JSON.parse(clean);
}

// ─── Math helpers ─────────────────────────────────────────────────────────────
function pct(n, d) {
  if (!d || d === 0) return null;
  return Math.round((n / d) * 1000) / 10;
}
function fmtPct(v) { return v === null ? '—' : `${v}%`; }
function mcrColor(v)  { return v === null ? '#666' : v >= 35 ? '#2e7d32' : v >= 25 ? '#e65100' : '#c62828'; }
function preColor(v)  { return v === null ? '#666' : v >= 60 ? '#2e7d32' : v >= 45 ? '#e65100' : '#c62828'; }

function fmtDelta(curr, prev) {
  if (curr === null || prev === null) return '';
  const d = Math.round((curr - prev) * 10) / 10;
  if (d > 0) return ` <span style="color:#2e7d32">(▲ ${d}pp)</span>`;
  if (d < 0) return ` <span style="color:#c62828">(▼ ${Math.abs(d)}pp)</span>`;
  return ` <span style="color:#666">(→ flat)</span>`;
}

// ─── Recommendations ──────────────────────────────────────────────────────────
function generateRecommendations(locSummaries) {
  const recs = [];

  const byMcr = locSummaries.filter(l => l.mcr !== null).sort((a, b) => a.mcr - b.mcr);
  if (byMcr.length > 0 && byMcr[0].mcr < 30) {
    recs.push(`<b>${byMcr[0].name}</b> had the lowest membership conversion at ${fmtPct(byMcr[0].mcr)} — coach on prospect identification and the membership ask this week. Focus on the 3 levers: service experience, simply asking, and confident framing.`);
  }

  const byPre = locSummaries.filter(l => l.prebook !== null).sort((a, b) => a.prebook - b.prebook);
  if (byPre.length > 0 && byPre[0].prebook < 55) {
    recs.push(`<b>${byPre[0].name}</b> pre-book rate of ${fmtPct(byPre[0].prebook)} is below target — reinforce the rebook script at checkout and make sure every esty is asking before the client leaves the room.`);
  }

  const allNmPre = locSummaries.filter(l => l.nmPrebook !== null);
  const avgNmPre = allNmPre.length > 0
    ? Math.round(allNmPre.reduce((s, l) => s + l.nmPrebook, 0) / allNmPre.length * 10) / 10
    : null;
  if (avgNmPre !== null && avgNmPre < 50) {
    recs.push(`Non-member pre-book is averaging ${fmtPct(avgNmPre)} across locations — every non-member who doesn't rebook is a churn risk. Make pre-booking non-members a team focus this week.`);
  }

  const improved = locSummaries.filter(l => l.mcrDelta !== null && l.mcrDelta > 3);
  if (improved.length > 0) {
    recs.push(`Great momentum at <b>${improved.map(l => l.name).join(' and ')}</b> — MCR up ${improved.map(l => `${l.mcrDelta}pp`).join('/')} week-over-week. Share what's working with the broader team.`);
  }

  if (recs.length === 0) {
    recs.push('All locations are tracking at or near target — keep reinforcing the membership ask and pre-book habit at checkout.');
    recs.push('Use this week to spot-check newer estheticians\' conversion conversations and offer real-time coaching on the floor.');
    recs.push('Review no-show trends at your Boston locations and ensure front desk is enforcing the cancellation policy consistently.');
  }

  return recs.slice(0, 3);
}

// ─── Email HTML ───────────────────────────────────────────────────────────────
function buildEmail(week, locSummaries, allStaffRows) {
  const recs = generateRecommendations(locSummaries);

  const LOCATIONS = [
    { name: 'Government Center', bq: 'MA Boston | Government Center 131' },
    { name: 'Medford',           bq: 'MA Medford | Central 144' },
    { name: 'Watertown',         bq: 'MA Watertown | Central 117' },
    { name: 'Crossroads KC',     bq: 'MO Kansas City | Crossroads 039' },
    { name: 'Overland Park',     bq: 'KS Overland Park | Oak Park 028' },
  ];

  const locSections = LOCATIONS.map(loc => {
    const summary = locSummaries.find(l => l.bq === loc.bq) || {};
    const staffRows = allStaffRows
      .filter(r => r.location_name === loc.bq && (Number(r.appts) || 0) >= 3)
      .map(r => ({
        name:    r.staff_name.replace(/⚡️\s?/g, ''),
        appts:   Math.round(Number(r.appts) || 0),
        mcr:     pct(Number(r.new_members), Number(r.prospects)),
        prebook: pct(Number(r.prebooks), Number(r.total_appts)),
      }))
      .sort((a, b) => b.appts - a.appts);

    const staffTableRows = staffRows.map(s => `
      <tr>
        <td style="padding:7px 10px;border-bottom:1px solid #f0f0f0">${s.name}</td>
        <td style="padding:7px 10px;border-bottom:1px solid #f0f0f0;text-align:center">${s.appts}</td>
        <td style="padding:7px 10px;border-bottom:1px solid #f0f0f0;text-align:center;color:${mcrColor(s.mcr)};font-weight:500">${fmtPct(s.mcr)}</td>
        <td style="padding:7px 10px;border-bottom:1px solid #f0f0f0;text-align:center;color:${preColor(s.prebook)};font-weight:500">${fmtPct(s.prebook)}</td>
      </tr>`).join('');

    return `
    <div style="margin-bottom:28px">
      <h3 style="font-size:15px;font-weight:600;color:#1a1a1a;margin:0 0 10px">${loc.name}</h3>
      <table style="width:100%;border-collapse:collapse;margin-bottom:12px">
        <tr>
          <td style="width:33%;padding:10px 14px;background:#f8f8f8;border-radius:6px;text-align:center">
            <div style="font-size:11px;color:#888;margin-bottom:2px">MEMBERSHIP CONV.</div>
            <div style="font-size:20px;font-weight:600;color:${mcrColor(summary.mcr)}">${fmtPct(summary.mcr)}</div>
            <div style="font-size:11px;color:#888">${fmtDelta(summary.mcr, summary.prevMcr)}</div>
          </td>
          <td style="width:4px"></td>
          <td style="width:33%;padding:10px 14px;background:#f8f8f8;border-radius:6px;text-align:center">
            <div style="font-size:11px;color:#888;margin-bottom:2px">PRE-BOOK RATE</div>
            <div style="font-size:20px;font-weight:600;color:${preColor(summary.prebook)}">${fmtPct(summary.prebook)}</div>
            <div style="font-size:11px;color:#888">${fmtDelta(summary.prebook, summary.prevPrebook)}</div>
          </td>
          <td style="width:4px"></td>
          <td style="width:33%;padding:10px 14px;background:#f8f8f8;border-radius:6px;text-align:center">
            <div style="font-size:11px;color:#888;margin-bottom:2px">NON-MEMBER PRE-BOOK</div>
            <div style="font-size:20px;font-weight:600;color:${preColor(summary.nmPrebook)}">${fmtPct(summary.nmPrebook)}</div>
            <div style="font-size:11px;color:#888">${fmtDelta(summary.nmPrebook, summary.prevNmPrebook)}</div>
          </td>
        </tr>
      </table>
      ${staffRows.length > 0 ? `
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead>
          <tr style="background:#f4f4f4">
            <th style="padding:7px 10px;text-align:left;font-weight:500;color:#666">Esthetician</th>
            <th style="padding:7px 10px;text-align:center;font-weight:500;color:#666">Appts</th>
            <th style="padding:7px 10px;text-align:center;font-weight:500;color:#666">MCR</th>
            <th style="padding:7px 10px;text-align:center;font-weight:500;color:#666">Pre-book</th>
          </tr>
        </thead>
        <tbody>${staffTableRows}</tbody>
      </table>` : '<p style="font-size:13px;color:#888">No staff data this week.</p>'}
    </div>`;
  }).join('<hr style="border:none;border-top:1px solid #eee;margin:0 0 24px">');

  const recItems = recs.map(r => `<li style="margin-bottom:10px;line-height:1.6">${r}</li>`).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1a1a;background:#fff;margin:0;padding:0">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <div style="border-bottom:2px solid #e8e0d5;padding-bottom:16px;margin-bottom:24px">
    <div style="font-size:11px;color:#888;letter-spacing:.06em;text-transform:uppercase;margin-bottom:4px">Hello Sugar</div>
    <h1 style="font-size:22px;font-weight:700;margin:0 0 4px">Weekly Performance Report</h1>
    <div style="font-size:13px;color:#888">${week.startHuman} – ${week.endHuman}</div>
  </div>
  ${locSections}
  <div style="background:#fffbf0;border-left:3px solid #f5a623;padding:16px 20px;border-radius:0 6px 6px 0;margin-bottom:24px">
    <h3 style="font-size:14px;font-weight:600;margin:0 0 10px;color:#b8860b">Recommendations for this week</h3>
    <ol style="margin:0;padding-left:18px;font-size:13px;color:#444">${recItems}</ol>
  </div>
  <div style="font-size:11px;color:#bbb;border-top:1px solid #eee;padding-top:12px;text-align:center">
    Auto-generated every Monday · Hello Sugar franchise reporting
  </div>
</div>
</body>
</html>`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('Starting Hello Sugar weekly report…');

  const week     = getWeekRange(1);
  const prevWeek = getWeekRange(2);
  console.log(`Week: ${week.start} → ${week.end}`);

  const { current: currentRows, prev: prevRows } = await queryViaClaudeAndBigQuery(week, prevWeek);
  console.log(`Got ${currentRows.length} current rows, ${prevRows.length} prev rows`);

  const LOCATIONS = [
    { name: 'Government Center', bq: 'MA Boston | Government Center 131' },
    { name: 'Medford',           bq: 'MA Medford | Central 144' },
    { name: 'Watertown',         bq: 'MA Watertown | Central 117' },
    { name: 'Crossroads KC',     bq: 'MO Kansas City | Crossroads 039' },
    { name: 'Overland Park',     bq: 'KS Overland Park | Oak Park 028' },
  ];

  const locSummaries = LOCATIONS.map(loc => {
    const rows = currentRows.filter(r => r.location_name === loc.bq);
    const prev = prevRows.find(r => r.location_name === loc.bq) || {};

    const tot = rows.reduce((a, r) => ({
      prospects:   a.prospects   + (Number(r.prospects)   || 0),
      new_members: a.new_members + (Number(r.new_members) || 0),
      total_appts: a.total_appts + (Number(r.total_appts) || 0),
      prebooks:    a.prebooks    + (Number(r.prebooks)    || 0),
      nm_appts:    a.nm_appts    + (Number(r.nm_appts)    || 0),
      nm_prebooks: a.nm_prebooks + (Number(r.nm_prebooks) || 0),
    }), { prospects:0, new_members:0, total_appts:0, prebooks:0, nm_appts:0, nm_prebooks:0 });

    const mcr       = pct(tot.new_members, tot.prospects);
    const prebook   = pct(tot.prebooks, tot.total_appts);
    const nmPrebook = pct(tot.nm_prebooks, tot.nm_appts);
    const prevMcr   = pct(Number(prev.new_members)||0, Number(prev.prospects)||0);
    const prevPre   = pct(Number(prev.prebooks)||0, Number(prev.total_appts)||0);
    const prevNmPre = pct(Number(prev.nm_prebooks)||0, Number(prev.nm_appts)||0);

    return {
      ...loc,
      mcr, prebook, nmPrebook,
      prevMcr, prevPrebook: prevPre, prevNmPrebook: prevNmPre,
      mcrDelta: mcr !== null && prevMcr !== null ? Math.round((mcr - prevMcr)*10)/10 : null,
    };
  });

  const html = buildEmail(week, locSummaries, currentRows);

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: GMAIL_USER, pass: GMAIL_PASS },
  });

  await transporter.sendMail({
    from:    `Hello Sugar Reports <${GMAIL_USER}>`,
    to:      RECIPIENT,
    subject: `Weekly Performance Report — ${week.startHuman}–${week.endHuman}`,
    html,
  });

  console.log(`Email sent to ${RECIPIENT}`);
}

main().catch(err => { console.error('Report failed:', err); process.exit(1); });
