-- NSE daily delivery volume data from sec_bhavdata_full (EQ series only).

CREATE TABLE IF NOT EXISTS nse_delivery (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  ttl_trd_qnty INTEGER,
  turnover_lacs REAL,
  deliv_qty INTEGER,
  deliv_per REAL,
  PRIMARY KEY (symbol, date)
);
CREATE INDEX IF NOT EXISTS idx_nse_delivery_date ON nse_delivery(date);
