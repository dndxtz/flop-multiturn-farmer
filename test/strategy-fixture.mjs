// Explicit test fixture only. Production strategy values are operator
// configuration; importing this file first lets unit tests exercise
// ranking and planning without bundled runtime defaults.
Object.assign(process.env, {
  FLOP_MIN_VOUCHER_EST: '0.20',
  FLOP_FALLBACK_MIN_VOUCHER_EST: '0.09',
  FLOP_PROMPT_TOKENS: '31000',
  FLOP_TURNS: '40',
  FLOP_MAX_DURATION: '3600',
  FLOP_MIN_DURATION: '1800',
  FLOP_CLOSE_MARGIN_BLOCKS: '1200',
  FLOP_OPEN_TIP_FLOP: '0.065',
  FLOP_SLOT_ESCROW_TARGET_DURATION: '2400',
  FLOP_SLOT_ESCROW_TARGET_MIN_FINISH_TIER: '3',
});
