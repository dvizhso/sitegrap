import express from 'express';

const app = express();

const PORT = Number(process.env.PORT || 3000);
const APIFY_TOKEN = String(process.env.APIFY_TOKEN || '').trim();
const ACTOR_ID = String(
  process.env.APIFY_ACTOR_ID || 'webdata_labs/google-maps-no-website-leads-scraper'
).trim();
const LEAD_LIMIT = Number(process.env.LEAD_LIMIT || 150);

const usage = new Map();

app.use(express.json({ limit: '64kb' }));

app.use(function (req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.ip || 'unknown';
}

function firstValue(item, keys) {
  for (const key of keys) {
    const value = item && item[key];
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return '';
}

function mapLead(item) {
  const name = String(firstValue(item, ['title', 'name', 'businessName', 'companyName']) || '').trim();
  if (!name) return null;

  const phone = String(firstValue(item, ['contactPhone', 'phone', 'phoneNumber']) || '').trim();
  const rating = Number(firstValue(item, ['rating', 'totalScore', 'stars']) || 0);
  const reviews = Number(firstValue(item, ['reviewsCount', 'reviewCount', 'reviews', 'userReviewsCount']) || 0);
  const rawScore = Number(firstValue(item, ['leadScore', 'score']) || 0);

  const computedScore = Math.max(
    0,
    Math.min(
      100,
      Math.round(rating * 16 + Math.log10(reviews + 1) * 12 + (phone ? 10 : 0))
    )
  );

  return {
    name: name,
    category: String(firstValue(item, ['categoryName', 'category', 'type']) || '').trim(),
    phone: phone,
    rating: Number.isFinite(rating) ? rating : 0,
    reviews: Number.isFinite(reviews) ? reviews : 0,
    score: rawScore > 0 && rawScore <= 100 ? Math.round(rawScore) : computedScore,
  };
}

app.get('/health', function (req, res) {
  res.json({
    ok: true,
    tokenConfigured: Boolean(APIFY_TOKEN),
    actorId: ACTOR_ID,
    leadLimit: LEAD_LIMIT,
  });
});

app.post('/api/leads', async function (req, res) {
  const body = req.body || {};
  const niche = String(body.niche || '').trim().slice(0, 80);
  const city = String(body.city || '').trim().slice(0, 80);
  const radius = Math.max(1, Math.min(50, Number(body.radius) || 10));

  if (!niche || !city) {
    res.status(400).json({ error: 'Вкажіть нішу та місто.' });
    return;
  }

  const ip = clientIp(req);
  const used = Number(usage.get(ip) || 0);

  if (used >= LEAD_LIMIT) {
    res.status(402).json({ error: 'Ліміт вичерпано. Оновіть тариф.' });
    return;
  }

  if (!APIFY_TOKEN) {
    res.status(500).json({ error: 'APIFY_TOKEN не задано на сервері.' });
    return;
  }

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ACTOR_ID)) {
    res.status(500).json({ error: 'APIFY_ACTOR_ID має вигляд "username/actor-name".' });
    return;
  }

  const remaining = Math.max(1, LEAD_LIMIT - used);
  const searchQuery = niche + ' in ' + city;

  const input = {
    searchQueries: [searchQuery],
    maxLeadsPerQuery: Math.min(50, remaining),
    leadFilter: 'no_website_only',
    minRating: 3.5,
    requirePhone: true,
    checkWebsiteStatus: false,
    searchRadiusKm: radius,
  };

  try {
    const runResponse = await fetch(
      'https://api.apify.com/v2/acts/' + ACTOR_ID +
      '/runs?token=' + encodeURIComponent(APIFY_TOKEN) +
      '&waitForFinish=120',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }
    );

    const runJson = await runResponse.json().catch(function () { return null; });

    if (!runResponse.ok || !runJson || !runJson.data) {
      const message = runJson && runJson.error && runJson.error.message
        ? runJson.error.message
        : 'Apify не запустив актор (HTTP ' + runResponse.status + ').';
      res.status(502).json({ error: message });
      return;
    }

    const datasetId = runJson.data.defaultDatasetId;
    if (!datasetId) {
      res.status(502).json({ error: 'Apify не повернув datasetId.' });
      return;
    }

    const itemsResponse = await fetch(
      'https://api.apify.com/v2/datasets/' + datasetId +
      '/items?token=' + encodeURIComponent(APIFY_TOKEN) +
      '&format=json'
    );

    const items = await itemsResponse.json().catch(function () { return []; });

    if (!itemsResponse.ok) {
      res.status(502).json({ error: 'Не вдалося отримати дані з Apify dataset.' });
      return;
    }

    const leads = (Array.isArray(items) ? items : [])
      .map(mapLead)
      .filter(Boolean)
      .slice(0, remaining);

    const newUsed = used + leads.length;
    usage.set(ip, newUsed);

    res.json({
      leads: leads,
      limit: LEAD_LIMIT,
      used: newUsed,
      demo: false,
    });
  } catch (error) {
    res.status(502).json({
      error: 'Помилка запиту до Apify: ' + String(error && error.message ? error.message : error),
    });
  }
});

app.listen(PORT, function () {
  console.log('SiteGap API listening on http://localhost:' + PORT);
});
