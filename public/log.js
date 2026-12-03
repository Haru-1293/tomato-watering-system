// =====================================================================
// 過去ログ画面ロジック
// =====================================================================

let chartInstance = null;
let currentRows = [];

function osakaTodayStr() {
  const now = new Date();
  const osaka = new Date(now.getTime() + 9 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${osaka.getUTCFullYear()}-${pad(osaka.getUTCMonth() + 1)}-${pad(osaka.getUTCDate())}`;
}

function setTodayLabel() {
  document.getElementById("today-label").textContent = osakaTodayStr().replace(/-/g, "/") + " 表示中";
}

function timeOnly(utcIsoStr) {
  return formatOsakaDateTime(utcIsoStr).split(" ")[1] || "--:--";
}

async function loadDate(dateStr) {
  const tbody = document.getElementById("log-tbody");
  tbody.innerHTML = `<tr><td colspan="6" class="skeleton">読み込み中...</td></tr>`;

  try {
    const rows = await apiFetch(`/api/logs/past?date=${dateStr}`);
    currentRows = rows;
    // テーブルは新しい記録が一番上に来るよう反転表示。
    // グラフは時系列（左が過去・右が最新）のままの方が読みやすいのでrowsそのまま使う。
    renderTable([...rows].reverse());
    renderChart(rows);
    document.getElementById("today-label").textContent = dateStr.replace(/-/g, "/") + " 表示中";
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="6" class="skeleton">読み込みに失敗しました: ${e.message}</td></tr>`;
  }
}

function renderTable(rows) {
  const tbody = document.getElementById("log-tbody");
  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="skeleton">この日のデータはありません</td></tr>`;
    return;
  }
  tbody.innerHTML = "";
  for (const row of rows) {
    const tr = document.createElement("tr");
    const hasImage = row.image_url && row.image_url.length > 0;
    // 新設(Ver.11.10): センサー未接続・読み取り失敗時は数値の代わりに「取得失敗」と明示する
    const tempHumOk = row.temp_hum_ok !== 0 && row.temp_hum_ok !== false;
    const moistureOk = row.moisture_ok !== 0 && row.moisture_ok !== false;
    const tempCell = tempHumOk ? row.temp : `<span class="hint">取得失敗</span>`;
    const humCell = tempHumOk ? row.hum : `<span class="hint">取得失敗</span>`;
    const moistureCell = moistureOk ? row.moisture : `<span class="hint">取得失敗</span>`;
    // 新設(Ver.11.11): CPU温度（旧ファームウェアのデータはnull）
    const cpuTempCell =
      row.cpu_temp !== null && row.cpu_temp !== undefined
        ? row.cpu_temp
        : `<span class="hint">--</span>`;
    tr.innerHTML = `
      <td>${timeOnly(row.created_at)}</td>
      <td>${tempCell}</td>
      <td>${humCell}</td>
      <td>${moistureCell}</td>
      <td>${cpuTempCell}</td>
      <td>${
        hasImage
          ? `<button class="btn btn-outline" data-file="${row.image_url}" style="padding:4px 10px; font-size:12px;">画像を表示</button>`
          : `<span class="hint">画像なし（夜間）</span>`
      }</td>
    `;
    tbody.appendChild(tr);
  }

  tbody.querySelectorAll("button[data-file]").forEach((btn) => {
    btn.addEventListener("click", () => showImage(btn.dataset.file, btn));
  });
}

async function showImage(filename, btn) {
  // クリック時に初めて非同期取得（R2枠節約、仕様書7章）
  const existing = document.getElementById(`img-${filename}`);
  if (existing) {
    existing.remove();
    btn.textContent = "画像を表示";
    return;
  }
  btn.textContent = "読み込み中...";
  try {
    const res = await fetch(`/api/images?file=${encodeURIComponent(filename)}`);
    if (!res.ok) throw new Error("取得失敗");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const tr = btn.closest("tr");
    const imgRow = document.createElement("tr");
    imgRow.id = `img-${filename}`;
    imgRow.innerHTML = `<td colspan="5"><img src="${url}" style="max-width:320px; border-radius:3px; display:block;" /></td>`;
    tr.after(imgRow);
    btn.textContent = "閉じる";
  } catch (e) {
    toast("画像の取得に失敗しました", true);
    btn.textContent = "画像を表示";
  }
}

function renderChart(rows) {
  const ctx = document.getElementById("chart");
  const emptyMsg = document.getElementById("chart-empty");

  if (chartInstance) {
    chartInstance.destroy();
    chartInstance = null;
  }

  if (rows.length === 0) {
    emptyMsg.style.display = "block";
    ctx.style.display = "none";
    return;
  }
  emptyMsg.style.display = "none";
  ctx.style.display = "block";

  const labels = rows.map((r) => timeOnly(r.created_at));
  // 新設(Ver.11.10): 取得失敗の値はグラフ上でnullにし、線を途切れさせる（0や100を実測のように描画しない）
  const tempData = rows.map((r) => (r.temp_hum_ok !== 0 && r.temp_hum_ok !== false ? r.temp : null));
  const humData = rows.map((r) => (r.temp_hum_ok !== 0 && r.temp_hum_ok !== false ? r.hum : null));
  const moistureData = rows.map((r) =>
    r.moisture_ok !== 0 && r.moisture_ok !== false ? r.moisture : null
  );
  // 新設(Ver.11.11): CPU温度（旧ファームウェアのデータはnull=欠測扱い）
  const cpuTempData = rows.map((r) => (r.cpu_temp !== null && r.cpu_temp !== undefined ? r.cpu_temp : null));

  chartInstance = new Chart(ctx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "気温(℃)",
          data: tempData,
          borderColor: "#c1432a",
          backgroundColor: "transparent",
          tension: 0.25,
          spanGaps: false,
          yAxisID: "yTemp",
        },
        {
          label: "CPU温度(℃)",
          data: cpuTempData,
          borderColor: "#8a5a3a",
          backgroundColor: "transparent",
          borderDash: [4, 3],
          tension: 0.25,
          spanGaps: false,
          yAxisID: "yTemp",
        },
        {
          label: "湿度(%)",
          data: humData,
          borderColor: "#46708a",
          backgroundColor: "transparent",
          tension: 0.25,
          spanGaps: false,
          yAxisID: "yPercent",
        },
        {
          label: "土壌水分(%)",
          data: moistureData,
          borderColor: "#4c7a4f",
          backgroundColor: "transparent",
          tension: 0.25,
          spanGaps: false,
          yAxisID: "yPercent",
        },
      ],
    },
    options: {
      responsive: true,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { labels: { font: { family: "Zen Kaku Gothic New" } } },
      },
      scales: {
        x: { ticks: { font: { family: "JetBrains Mono", size: 10 } } },
        // 新設(Ver.11.11): 気温・CPU温度(℃)と湿度・土壌水分(%)を別軸で表示
        yTemp: {
          type: "linear",
          position: "left",
          title: { display: true, text: "℃", font: { family: "Zen Kaku Gothic New" } },
          ticks: { font: { family: "JetBrains Mono", size: 10 } },
        },
        yPercent: {
          type: "linear",
          position: "right",
          min: 0,
          max: 100,
          title: { display: true, text: "%", font: { family: "Zen Kaku Gothic New" } },
          ticks: { font: { family: "JetBrains Mono", size: 10 } },
          grid: { drawOnChartArea: false },
        },
      },
    },
  });
}

function downloadCsv() {
  if (currentRows.length === 0) {
    toast("ダウンロードするデータがありません", true);
    return;
  }
  const header = "time,temp,hum,moisture,temp_hum_ok,moisture_ok,cpu_temp,image_url\n";
  const body = currentRows
    .map(
      (r) =>
        `${r.created_at},${r.temp},${r.hum},${r.moisture},${r.temp_hum_ok !== 0 && r.temp_hum_ok !== false},${
          r.moisture_ok !== 0 && r.moisture_ok !== false
        },${r.cpu_temp ?? ""},${r.image_url}`
    )
    .join("\n");
  const blob = new Blob([header + body], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `tomato_log_${document.getElementById("date-input").value}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

document.getElementById("btn-load").addEventListener("click", () => {
  const dateStr = document.getElementById("date-input").value;
  if (!dateStr) {
    toast("日付を選択してください", true);
    return;
  }
  loadDate(dateStr);
});

document.getElementById("btn-csv").addEventListener("click", downloadCsv);

setTodayLabel();
document.getElementById("date-input").value = osakaTodayStr();
loadDate(osakaTodayStr());
