const { getRates } = require('./_lib/rates');

module.exports = async (req, res) => {
  try {
    const data = await getRates();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json(data);
  } catch {
    res.status(502).json({ error: 'rates unavailable' });
  }
};
