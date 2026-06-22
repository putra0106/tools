require("dotenv").config();
const { Pool } = require("pg");
const { google } = require("googleapis");
const authorize = require("./auth");

// CONNECT DB
const pool = new Pool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  port: 5432,
});

// RANGE BULAN & TAHUN
function getMonthYearRange(month, year) {
  const start = new Date(year, month - 1, 1);
  start.setHours(0, 0, 0, 0);

  const end = new Date(year, month, 1);
  end.setHours(0, 0, 0, 0);

  return { start, end };
}

async function run() {
  try {
    const auth = await authorize();
    const sheets = google.sheets({ version: "v4", auth });

    // === AMBIL BULAN & TAHUN DARI SHEET CONTROL ===
    const controlResp = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range: "CONTROL!B9:C9",
    });

    const month = parseInt(controlResp.data.values?.[0]?.[0]);
    const year = parseInt(controlResp.data.values?.[0]?.[1]);

    if (!month || !year) {
      throw new Error("Bulan / Tahun belum diisi di sheet CONTROL");
    }

    const { start, end } = getMonthYearRange(month, year);

    // === QUERY DATABASE ===
    const result = await pool.query(
      `
      SELECT 
        h.obi_notrans AS no_trans,
to_char(h.obi_tglpb, 'YYYY-MM-DD') AS tanggal_pb,
        h.obi_kdmember AS kode_member,
        split_part(h.obi_nopb, '/', 1) AS no_pb,
        c.cus_namamember AS nama_member,
        c.cus_nosalesman AS salesman,
        cc.crm_kecamatan_usaha AS kecamatan,
        CASE
          WHEN h.obi_recid IS NULL THEN 'SIAP SEND HH'
          WHEN h.obi_recid = '1' THEN 'SIAP PICKING'
          WHEN h.obi_recid = '2' THEN 'SIAP PACKING'
          WHEN h.obi_recid = '3' THEN 'SIAP DSP'
          WHEN h.obi_recid = '4' THEN 'KONFIRMASI PEMBAYARAN'
          WHEN h.obi_recid = '5' THEN 'SIAP STRUK'
          WHEN h.obi_recid = '6' THEN 'SELESAI STRUK'
          WHEN h.obi_recid LIKE '%B%' THEN 'BATAL'
        END AS status_pb,
        CASE 
          WHEN h.obi_kdekspedisi = 'Ambil di Stock Point Indogrosir' THEN 'Ambil Toko'
          WHEN h.obi_kdekspedisi = 'Indopaket Mobil (Max 2 Ton)' THEN 'COD MOBIL'
          WHEN h.obi_kdekspedisi = 'Indopaket Motor (Max 25kg) NEXTDAY' THEN 'COD MOTOR'
        END AS status_pengiriman,
TO_CHAR(
    SUM(h.obi_ttlorder + h.obi_ttlppn - COALESCE(p.cashback_order, 0)),
    'FM999999999999999'
) AS total_rp     FROM tbtr_obi_h h
      LEFT JOIN tbmaster_customer c ON c.cus_kodemember = h.obi_kdmember
      LEFT JOIN tbmaster_customercrm cc ON c.cus_kodemember = cc.crm_kodemember
      LEFT JOIN (
        SELECT no_pb, SUM(cashback_order) AS cashback_order
        FROM promo_klikigr
        GROUP BY no_pb
      ) p ON p.no_pb = h.obi_nopb
      WHERE h.obi_tgltrans >= $1
        AND h.obi_tgltrans <  $2
      GROUP BY
        h.obi_notrans,
        h.obi_tglpb,
        h.obi_nopb,
        h.obi_kdmember,
        c.cus_namamember,
        c.cus_nosalesman,
        cc.crm_kecamatan_usaha,
        h.obi_recid,
        h.obi_kdekspedisi
      ORDER BY h.obi_tglpb
      `,
      [start, end],
    );

    if (!result.rows.length) {
      console.log("⚠️ Tidak ada data untuk periode ini");
      return;
    }

    // === FORMAT KE SHEET ===
    const values = [
      [
        "no",
        "no_pb",
        "tanggal_pb",
        "kode_member",
        "nama_member",
        "salesman",
        "kecamatan",
        "no_trans",
        "status_pb",
        "status_pengiriman",
        "total_rp",
      ],
      ...result.rows.map((r, i) => [
        i + 1,
        r.no_pb,
        new Date(r.tanggal_pb).toISOString().slice(0, 10),
        r.kode_member,
        r.nama_member,
        r.salesman,
        r.kecamatan,
        r.no_trans,
        r.status_pb,
        r.status_pengiriman,
        r.total_rp,
      ]),
    ];

    // CLEAR DATA LAMA
    await sheets.spreadsheets.values.clear({
      spreadsheetId: process.env.SHEET_ID,
      range: "PO YANG MASUK!A1:Z",
    });

    // INSERT DATA BARU
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: "PO YANG MASUK!A1",
      valueInputOption: "RAW",
      requestBody: { values },
    });

    console.log(`✅ Report ${month}/${year} berhasil diupdate`);
  } catch (err) {
    console.error("❌ Error:", err.message);
  } finally {
    await pool.end();
  }
}

run();
