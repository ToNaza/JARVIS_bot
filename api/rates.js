const { getRates } = require('./_lib/rates');

module.exports = async (req, res) => {
  const fresh = req.query && req.query.fresh === '1';
  try {
    const data = await getRates({ fresh });
    res.setHeader('Cache-Control', fresh ? 'no-store' : 'public, s-maxage=60, stale-while-revalidate=120');
    res.status(200).json(data);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: 'rates unavailable' });
  }
};
