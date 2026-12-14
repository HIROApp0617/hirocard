// HIROcard OCR Relay Worker v1.3.0 (Cloudflare Workers + Gemini API - Multi-Card Batch Support)
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-HIRO-Secret',
  'Access-Control-Max-Age': '86400',
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function parseDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return {
    inline_data: {
      mime_type: m[1],
      data: m[2],
    },
  };
}

function normalizeCard(raw, validTagSet) {
  const suggestedTags = Array.isArray(raw?.suggestedTags)
    ? raw.suggestedTags.filter((t) => validTagSet.has(t)).slice(0, 3)
    : [];

  return {
    company: String(raw?.company || '').trim(),
    companyKana: String(raw?.companyKana || '').trim(),
    dept: String(raw?.dept || '').trim(),
    title: String(raw?.title || '').trim(),
    name: String(raw?.name || '').trim(),
    nameKana: String(raw?.nameKana || '').trim(),
    mobile: String(raw?.mobile || '').trim(),
    tel: String(raw?.tel || '').trim(),
    fax: String(raw?.fax || '').trim(),
    email: String(raw?.email || '').trim(),
    zip: String(raw?.zip || '').trim().replace(/^〒/, ''),
    address: String(raw?.address || '').trim(),
    url: String(raw?.url || '').trim(),
    memo: String(raw?.memo || '').trim(),
    suggestedTags,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonRes({
        ok: true,
        service: 'hirocard-ocr',
        version: '1.3.0',
        model: GEMINI_MODEL,
        hasApiKey: Boolean(env.GEMINI_API_KEY),
      });
    }

    if (url.pathname === '/ocr' && request.method === 'POST') {
      if (env.OCR_SECRET) {
        const reqSecret = request.headers.get('X-HIRO-Secret') || '';
        if (reqSecret !== env.OCR_SECRET) {
          return jsonRes({ ok: false, error: '認証シークレットが一致しません' }, 401);
        }
      }

      if (!env.GEMINI_API_KEY) {
        return jsonRes({ ok: false, error: 'Worker側に GEMINI_API_KEY が未設定です' }, 500);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonRes({ ok: false, error: 'JSON形式が不正です' }, 400);
      }

      const imageParts = [];
      if (Array.isArray(body.images)) {
        for (const img of body.images) {
          const part = parseDataUrl(img);
          if (part) imageParts.push(part);
        }
      }
      if (imageParts.length === 0 && body.frontImage) {
        const frontPart = parseDataUrl(body.frontImage);
        if (frontPart) imageParts.push(frontPart);
        const backPart = parseDataUrl(body.backImage);
        if (backPart) imageParts.push(backPart);
      }

      if (imageParts.length === 0) {
        return jsonRes({ ok: false, error: '名刺画像が送信されていません' }, 400);
      }

      const availableTags = Array.isArray(body.availableTags) ? body.availableTags : [];

      const prompt = [
        'あなたは日本の建設・建築業界向け名刺管理アプリ「HIROcard」のAI名刺OCRエンジンです。',
        '添付された画像には、1枚の名刺だけでなく、1枚の写真の中に複数枚の名刺が並んで写っている場合や、複数枚の画像が送られる場合があります。',
        '写っているすべての名刺（表面）を1枚ずつ漏れなく判別し、人数分の名刺データをJSON配列「cards」に格納して返してください。',
        '記載がない項目は空文字 "" にしてください。推測や捏造はしないでください。',
        '',
        '【出力JSON形式（必ずこの形式のみ出力）】',
        '{',
        '  "cards": [',
        '    {',
        '      "company": "会社名・屋号（株式会社・有限会社等の法人格も含む）",',
        '      "companyKana": "会社名フリガナ（全角カタカナ、株式会社などの法人格は除く）",',
        '      "dept": "部署名",',
        '      "title": "役職・資格名",',
        '      "name": "氏名（姓と名の間に半角スペース1つ）",',
        '      "nameKana": "氏名フリガナ（全角カタカナ、姓と名の間に半角スペース1つ）",',
        '      "mobile": "携帯電話（090/080/070等、ハイフン区切り）",',
        '      "tel": "会社電話・代表電話・直通電話（ハイフン区切り）",',
        '      "fax": "FAX番号（ハイフン区切り）",',
        '      "email": "メールアドレス",',
        '      "zip": "郵便番号（xxx-xxxx形式、〒記号は除く）",',
        '      "address": "都道府県から始まる住所（ビル名・階数含む）",',
        '      "url": "WebサイトURL",',
        '      "memo": "事業内容・保有資格・建設業許可番号・複数営業所などの重要補足（簡潔に）",',
        '      "suggestedTags": ["候補タグから該当するものを最大3つ"]',
        '    }',
        '  ]',
        '}',
        '',
        `【選択可能なタグ一覧】${JSON.stringify(availableTags)}`,
      ].join('\n');

      const parts = [{ text: prompt }, ...imageParts];

      try {
        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts }],
              generationConfig: {
                temperature: 0.1,
                responseMimeType: 'application/json',
              },
            }),
          }
        );

        const geminiJson = await geminiRes.json();
        if (!geminiRes.ok) {
          const msg = (geminiJson.error && geminiJson.error.message) || `Gemini APIエラー (${geminiRes.status})`;
          return jsonRes({ ok: false, error: msg }, 502);
        }

        const rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        const parsed = JSON.parse(cleaned);

        const validTagSet = new Set(availableTags);
        const rawCards = Array.isArray(parsed.cards)
          ? parsed.cards
          : Array.isArray(parsed)
          ? parsed
          : [parsed];

        const cards = rawCards
          .map((item) => normalizeCard(item, validTagSet))
          .filter((c) => c.company || c.name || c.tel || c.mobile || c.email);

        if (cards.length === 0) {
          return jsonRes({ ok: false, error: '画像から名刺情報を読み取れませんでした' }, 422);
        }

        return jsonRes({
          ok: true,
          count: cards.length,
          cards,
          data: cards[0],
        });
      } catch (e) {
        return jsonRes({ ok: false, error: e.message || 'AI解析処理エラー' }, 500);
      }
    }

    return jsonRes({ ok: false, error: 'Not Found' }, 404);
  },
};
