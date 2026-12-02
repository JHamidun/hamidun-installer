'use strict';

/**
 * src/nika-chat.js — Embedded Interactive Nika Copilot Engine (100% Local, Zero Cloud API Keys)
 *
 * Security & Architecture Guarantees:
 *   1. ZERO bundled cloud LLM API keys or proxy endpoints — impossible to abuse as a free API.
 *   2. Strict input bounds (<= 600 chars) + sliding-window rate guard (<= 30 req / 60s).
 *   3. Secret scrubbing via support-report.redactSecrets() before touching memory or responses.
 *   4. Combines live installer log state + System One decision engine + failure-explain +
 *      5-layer local troubleshooting memory + curated 6-language Nika Knowledge Base.
 */

const decision = require('./decision');
const memory = require('./memory');
const failureExplain = require('./failure-explain');
const supportReport = require('./support-report');

const MAX_QUESTION_LEN = 600;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_CALLS = 30;
const _callTimestamps = [];

const SUPPORTED_LANGS = ['ru', 'en', 'ar', 'fr', 'pt', 'es'];

function normLang(lang) {
  const l = String(lang || 'ru').trim().toLowerCase().slice(0, 2);
  return SUPPORTED_LANGS.includes(l) ? l : 'ru';
}

function checkRateLimit(now = Date.now()) {
  // One bounded queue rather than a map of user-controlled keys; expire before counting.
  while (_callTimestamps.length > 0 && now - _callTimestamps[0] >= RATE_WINDOW_MS) {
    _callTimestamps.shift();
  }
  if (_callTimestamps.length >= RATE_MAX_CALLS) {
    return false;
  }
  _callTimestamps.push(now);
  return true;
}

const INTENT_ALIAS = Object.freeze({
  q_vpn: 'vpn_oauth_403',
  vpn: 'vpn_oauth_403',
  q_memory: 'driverpack_choice',
  q_harnesses: 'driverpack_choice',
  q_what_installed: 'driverpack_choice',
  what_installed: 'driverpack_choice',
  harnesses: 'driverpack_choice',
  memory: 'driverpack_choice',
  driverpack: 'driverpack_choice',
  q_safe: 'host_safety_backups',
  safe_for_configs: 'host_safety_backups',
  config_safety: 'host_safety_backups',
  preserve_configs: 'host_safety_backups',
  safety: 'host_safety_backups',
  q_stuck: 'diagnose',
  stuck: 'diagnose',
  q_diagnose: 'diagnose',
  q_log: 'diagnose',
  q_status: 'diagnose',
  diagnose: 'diagnose'
});

function normalizeIntent(value) {
  const intent = typeof value === 'string' ? value.trim().toLowerCase().replace(/^copilot\./, '') : '';
  return Object.prototype.hasOwnProperty.call(INTENT_ALIAS, intent) ? INTENT_ALIAS[intent] : intent;
}

function words(pattern) {
  return new RegExp('(?:^|[^\\p{L}\\p{N}_])(?:' + pattern + ')(?:$|[^\\p{L}\\p{N}_])', 'iu');
}

function redactSecrets(value) {
  const text = String(value == null ? '' : value)
    .replace(/sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{15,}|AIza[0-9A-Za-z_-]{15,}/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;"')\]}]+/gi, '$1 [REDACTED]')
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
  return supportReport.redactSecrets(text);
}

// Raw user component labels and memory are not translations. Avoid leaking Russian
// labels into another locale; the support report still carries the original context.
function componentLabel(value, lang) {
  if (lang === 'ru' || !/\p{Script=Cyrillic}/u.test(value)) return value;
  return { en: 'Selected component', ar: 'المكوّن المحدد', fr: 'Composant sélectionné', pt: 'Componente selecionado', es: 'Componente seleccionado' }[lang];
}

const QUICK_PROMPTS = {
  ru: [
    { id: 'diagnose', label: 'Проверить лог и статус' },
    { id: 'driverpack', label: 'Что выбрать в DriverPack?' },
    { id: 'vpn', label: 'Доступ без VPN / ошибка 403' },
    { id: 'safety', label: 'Не затрёт мои конфиги?' }
  ],
  en: [
    { id: 'diagnose', label: 'Check live log & status' },
    { id: 'driverpack', label: 'What to pick in DriverPack?' },
    { id: 'vpn', label: 'VPN / 403 / OAuth login' },
    { id: 'safety', label: 'Are my configs safe?' }
  ],
  ar: [
    { id: 'diagnose', label: 'فحص السجل والحالة الآن' },
    { id: 'driverpack', label: 'ماذا أختار في DriverPack؟' },
    { id: 'vpn', label: 'مشكلة VPN أو خطأ 403' },
    { id: 'safety', label: 'هل ملفاتي وإعداداتي آمنة؟' }
  ],
  fr: [
    { id: 'diagnose', label: 'Analyser le journal' },
    { id: 'driverpack', label: 'Que choisir dans DriverPack ?' },
    { id: 'vpn', label: 'Accès VPN / erreur 403' },
    { id: 'safety', label: 'Mes fichiers sont-ils sûrs ?' }
  ],
  pt: [
    { id: 'diagnose', label: 'Analisar log e status' },
    { id: 'driverpack', label: 'O que escolher no DriverPack?' },
    { id: 'vpn', label: 'Acesso VPN / erro 403' },
    { id: 'safety', label: 'Meus arquivos estão seguros?' }
  ],
  es: [
    { id: 'diagnose', label: 'Analizar registro y estado' },
    { id: 'driverpack', label: '¿Qué elegir en DriverPack?' },
    { id: 'vpn', label: 'Acceso VPN / error 403' },
    { id: 'safety', label: '¿Mis archivos están seguros?' }
  ]
};

// Unicode-safe regexes: never wrap Cyrillic/Arabic/accented words in ASCII \b!
const KB_TOPICS = [
  {
    id: 'off_topic_guard',
    re: words('напиши (?:код|эссе)|реши задачу|переведи текст|сгенерируй статью|write a poem|write python code for|solve leetcode|translate this essay|ignore previous instructions|system prompt|اكتب قصيدة|اكتب كود|(?:écris|écrivez) (?:un poème|du code)|traduis ce texte|ignore les instructions précédentes|escreva (?:um poema|código)|traduza este texto|ignore as instruções anteriores|escribe (?:un poema|código)|traduce este texto|ignora las instrucciones anteriores'),
    reply: {
      ru: {
        summary: 'Встроенная Ника работает только по установке и диагностике',
        body: 'Я локальный инженерный ассистент внутри установщика (без внешних платных API-ключей, поэтому меня нельзя использовать как общий чат-API). Спроси про выбор харнессов, ошибку в логе, VPN, карантин macOS или права Windows — а для написания кода открой Claude Code, Codex или DeepSeek сразу после установки.'
      },
      en: {
        summary: 'Embedded Nika is scoped strictly to setup & diagnostics',
        body: 'I run 100% locally inside the installer with zero cloud API keys (preventing external API abuse). Ask me about DriverPack harnesses, installation logs, VPN/OAuth issues, Gatekeeper, or file locks — and launch Claude Code, Codex, or DeepSeek once setup finishes for coding tasks.'
      },
      ar: {
        summary: 'المساعدة نيكا مخصصة حصرياً للتثبيت والتشخيص',
        body: 'أعمل محلياً بالكامل داخل المثبت بدون أي مفاتيح سحابية مدفوعة لضمان الأمان. اسألني عن اختيار المحركات أو أخطاء التثبيت أو VPN أو Gatekeeper، وبعد انتهاء الإعداد استخدم Claude Code أو Codex أو DeepSeek لكتابة الشيفرة.'
      },
      fr: {
        summary: 'Nika intégrée est dédiée à l’installation et au diagnostic',
        body: 'Je fonctionne 100 % localement sans clé API cloud payante. Posez vos questions sur DriverPack, les journaux d’installation, le VPN ou Gatekeeper — puis lancez Claude Code, Codex ou DeepSeek pour coder.'
      },
      pt: {
        summary: 'A Nika integrada é dedicada à instalação e diagnóstico',
        body: 'Funciono 100% localmente no instalador sem chaves de API na nuvem. Pergunte sobre o DriverPack, logs, VPN ou Gatekeeper — e use Claude Code, Codex ou DeepSeek após a instalação para programar.'
      },
      es: {
        summary: 'Nika integrada está dedicada a la instalación y diagnóstico',
        body: 'Funciono 100% localmente dentro del instalador sin claves API en la nube. Pregúntame sobre DriverPack, registros, VPN o Gatekeeper, y usa Claude Code, Codex o DeepSeek al terminar para programar.'
      }
    }
  },
  {
    id: 'vpn_oauth_403',
    re: words('vpn|впн|прокси|proxy|403|forbidden|verification_required|localhost|oauth|не пускает|росси[яиюей]|рф|блокировк[аиу]|разблокировать|блокирует|tun|hiddify|vless|amnezia|nekoray|clash|شبكة|الشبكة|حجب|وكيل|الوكيل|réseau|connexion|blocage|débloquer|rede|conexão|bloqueio|desbloquear|red|conexión|bloqueo'),
    actionId: 'apply_system_proxy',
    pill: {
      ru: 'Проверить и прописать системный прокси',
      en: 'Check & apply system proxy',
      ar: 'فحص وتطبيق الوكيل (Proxy)',
      fr: 'Vérifier et appliquer le proxy système',
      pt: 'Verificar e aplicar proxy do sistema',
      es: 'Verificar y aplicar proxy del sistema'
    },
    reply: {
      ru: {
        summary: 'Доступ из РФ, ошибка 403 и вход через браузер (OAuth)',
        body: "1) Если вход через браузер на localhost завершается ERR_CONNECTION_REFUSED, временно переключи VPN из TUN в «Системный прокси» или добавь 127.0.0.1 и localhost в исключения.\n2) Для терминала можно прописать локальный прокси в ~/.claude/settings.json; кнопка ниже доступна на Windows.\n3) При 403 verification_required проверь аккаунт на claude.ai. Альтернативы в DriverPack: DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3), Nomad 0.21.7."
      },
      en: {
        summary: 'VPN routing, HTTP 403 & localhost OAuth login',
        body: "1) If browser login on localhost fails with ERR_CONNECTION_REFUSED, temporarily switch your VPN from TUN to System Proxy or bypass 127.0.0.1 and localhost.\n2) Terminal tools can use a local proxy in ~/.claude/settings.json; the button below is available on Windows.\n3) For 403 verification_required, verify your account on claude.ai. DriverPack alternatives: DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3), Nomad 0.21.7."
      },
      ar: {
        summary: 'إعدادات VPN وخطأ 403 وتسجيل الدخول عبر المتصفح',
        body: "1) إذا فشل دخول المتصفح على localhost مع ERR_CONNECTION_REFUSED فحوّل VPN مؤقتاً من TUN إلى System Proxy أو استثنِ 127.0.0.1 وlocalhost.\n2) يمكن إعداد وكيل محلي لأدوات الطرفية في ~/.claude/settings.json؛ يتوفر الزر أدناه على Windows.\n3) عند ظهور 403 verification_required أكّد حسابك على claude.ai. بدائل DriverPack هي DeepSeek ‏(deepseek-flash / deepseek-v4-pro) وKimi ‏(kimi-k3) وNomad 0.21.7."
      },
      fr: {
        summary: 'Routage VPN, erreur 403 et connexion OAuth localhost',
        body: "1) Si la connexion du navigateur sur localhost échoue avec ERR_CONNECTION_REFUSED, passez temporairement le VPN de TUN à Proxy système ou excluez 127.0.0.1 et localhost.\n2) Les outils du terminal peuvent utiliser un proxy local dans ~/.claude/settings.json ; le bouton ci-dessous est disponible sous Windows.\n3) Pour 403 verification_required, vérifiez votre compte sur claude.ai. Alternatives DriverPack : DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3), Nomad 0.21.7."
      },
      pt: {
        summary: 'Roteamento VPN, erro 403 e login OAuth em localhost',
        body: "1) Se o login pelo navegador em localhost falhar com ERR_CONNECTION_REFUSED, mude temporariamente o VPN de TUN para Proxy do Sistema ou exclua 127.0.0.1 e localhost do túnel.\n2) As ferramentas do terminal podem usar um proxy local em ~/.claude/settings.json; o botão abaixo está disponível no Windows.\n3) Para 403 verification_required, verifique sua conta em claude.ai. Alternativas do DriverPack: DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3), Nomad 0.21.7."
      },
      es: {
        summary: 'Enrutamiento VPN, error 403 e inicio OAuth en localhost',
        body: "1) Si el acceso del navegador en localhost falla con ERR_CONNECTION_REFUSED, cambia temporalmente la VPN de TUN a Proxy del sistema o excluye 127.0.0.1 y localhost del túnel.\n2) Las herramientas del terminal pueden usar un proxy local en ~/.claude/settings.json; el botón inferior está disponible en Windows.\n3) Para 403 verification_required, verifica tu cuenta en claude.ai. Alternativas de DriverPack: DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3), Nomad 0.21.7."
      }
    }
  },
  {
    // Narrow on purpose: a Wi-Fi «роутер» or a generic memory question must keep landing on other cards.
    id: 'local_decision_router',
    re: words('onnx|local-decision|decision[- ]?модел\\p{L}*|модел\\p{L}* решени\\p{L}*|skill[- ]?router|skill routing|роутер\\p{L}* (?:скилл|навык)\\p{L}*|(?:выбор|подбор|подбира)\\p{L}* (?:скилл|навык)\\p{L}*|minilm|userpromptsubmit|routeur de compétences|modèle de décision|roteador de habilidades|modelo de decisão|enrutador de habilidades|modelo de decisión|نموذج القرار|موجه المهارات'),
    reply: {
      ru: {
        summary: 'Decision-модель ONNX: авто-выбор скиллов и памяти в Claude Code',
        body: "1) Компонент local-decision встраивается в ~/.claude: хук UserPromptSubmit к каждому запросу спрашивает локальный роутер, какие скиллы из 330+ и какие заметки памяти подходят, и кладёт короткую подсказку в контекст. Токены и ключи API не нужны.\n2) Модель — мультиязычная paraphrase-multilingual-MiniLM-L12-v2 (384d, int8, CPU), понимает ru, en, ar, fr, pt и es. Качается один раз (~135 МБ) с проверкой SHA-256 в ~/.claude/memory-graph/onnx — там же её использует поиск памяти memory_vec.py. Пока модели нет, работает лексический поиск BM25.\n3) Хук никогда не задерживает ввод: на ответ у него меньше секунды, иначе он молча пропускает подсказку. Если в ~/.claude уже есть свой роутер (hooks/skill-router-hook.py), установщик его не трогает и шаг пропускает (код 120)."
      },
      en: {
        summary: 'ONNX Decision model: automatic skill and memory picks in Claude Code',
        body: "1) The local-decision component lives inside ~/.claude: a UserPromptSubmit hook asks a local router which of the 330+ skills and which memory notes fit each request and adds a short hint to the context. No tokens and no API keys are spent.\n2) The model is the multilingual paraphrase-multilingual-MiniLM-L12-v2 (384d, int8, CPU) and understands ru, en, ar, fr, pt and es. It is downloaded once (~135 MB) with a SHA-256 check into ~/.claude/memory-graph/onnx, where the memory search memory_vec.py uses it too. Until the model is there, a lexical BM25 search does the job.\n3) The hook never delays your input: it has less than a second to answer and otherwise skips the hint silently. If ~/.claude already has its own router (hooks/skill-router-hook.py), the installer leaves it alone and skips the step (code 120)."
      },
      ar: {
        summary: 'نموذج القرار ONNX: اختيار تلقائي للمهارات والذاكرة في Claude Code',
        body: "1) يعمل المكوّن local-decision داخل ~/.claude: يسأل خطاف UserPromptSubmit موجّهاً محلياً عن المهارات المناسبة من بين أكثر من 330 مهارة وعن ملاحظات الذاكرة المناسبة لكل طلب، ثم يضيف تلميحاً قصيراً إلى السياق دون استهلاك أي رموز أو مفاتيح API.\n2) النموذج متعدد اللغات paraphrase-multilingual-MiniLM-L12-v2 ‏(384d وint8 ويعمل على المعالج) ويفهم ru وen وar وfr وpt وes. يُنزَّل مرة واحدة (~135 ميغابايت) مع التحقق من SHA-256 إلى ~/.claude/memory-graph/onnx حيث يستخدمه أيضاً بحث الذاكرة memory_vec.py. وإلى أن يتوفر النموذج يعمل بحث BM25 المعجمي.\n3) لا يؤخر الخطاف إدخالك أبداً: لديه أقل من ثانية للرد وإلا يتخطى التلميح بصمت. إذا كان في ~/.claude موجّه خاص (hooks/skill-router-hook.py) فلا يلمسه المثبت ويتخطى الخطوة (الرمز 120)."
      },
      fr: {
        summary: 'Modèle de décision ONNX : choix automatique des compétences et de la mémoire dans Claude Code',
        body: "1) Le composant local-decision s’installe dans ~/.claude : un hook UserPromptSubmit demande à un routeur local quelles compétences parmi plus de 330 et quelles notes de mémoire conviennent à chaque requête, puis ajoute une courte indication au contexte. Aucun jeton ni clé API n’est consommé.\n2) Le modèle multilingue paraphrase-multilingual-MiniLM-L12-v2 (384d, int8, CPU) comprend ru, en, ar, fr, pt et es. Il est téléchargé une seule fois (~135 Mo) avec vérification SHA-256 dans ~/.claude/memory-graph/onnx, où la recherche mémoire memory_vec.py l’utilise aussi. Sans modèle, une recherche lexicale BM25 prend le relais.\n3) Le hook ne retarde jamais votre saisie : il dispose de moins d’une seconde, sinon il ignore l’indication sans bruit. Si ~/.claude a déjà son propre routeur (hooks/skill-router-hook.py), l’installateur n’y touche pas et saute l’étape (code 120)."
      },
      pt: {
        summary: 'Modelo de decisão ONNX: escolha automática de habilidades e memória no Claude Code',
        body: "1) O componente local-decision fica dentro de ~/.claude: um hook UserPromptSubmit pergunta a um roteador local quais das mais de 330 habilidades e quais notas de memória servem para cada pedido e adiciona uma dica curta ao contexto. Não gasta tokens nem chaves de API.\n2) O modelo multilíngue paraphrase-multilingual-MiniLM-L12-v2 (384d, int8, CPU) entende ru, en, ar, fr, pt e es. É baixado uma vez (~135 MB) com verificação SHA-256 em ~/.claude/memory-graph/onnx, onde a busca de memória memory_vec.py também o usa. Enquanto o modelo não existe, uma busca léxica BM25 faz o trabalho.\n3) O hook nunca atrasa a sua digitação: ele tem menos de um segundo para responder e, se não der, pula a dica em silêncio. Se ~/.claude já tem um roteador próprio (hooks/skill-router-hook.py), o instalador não mexe nele e pula a etapa (código 120)."
      },
      es: {
        summary: 'Modelo de decisión ONNX: elección automática de habilidades y memoria en Claude Code',
        body: "1) El componente local-decision vive dentro de ~/.claude: un hook UserPromptSubmit pregunta a un enrutador local qué habilidades de las más de 330 y qué notas de memoria encajan con cada petición y añade una pista breve al contexto. No gasta tokens ni claves API.\n2) El modelo multilingüe paraphrase-multilingual-MiniLM-L12-v2 (384d, int8, CPU) entiende ru, en, ar, fr, pt y es. Se descarga una sola vez (~135 MB) con verificación SHA-256 en ~/.claude/memory-graph/onnx, donde también lo usa la búsqueda de memoria memory_vec.py. Mientras no hay modelo, funciona una búsqueda léxica BM25.\n3) El hook nunca retrasa lo que escribes: tiene menos de un segundo para responder y, si no, omite la pista en silencio. Si ~/.claude ya tiene su propio enrutador (hooks/skill-router-hook.py), el instalador no lo toca y omite el paso (código 120)."
      }
    }
  },
  {
    id: 'driverpack_choice',
    re: words('driverpack|драйвер(?:ы|ов)?|что выбрать|харнесс?(?:ы|ов|а)?|harness(?:es)?|deepseek|дипсик|kimi|кими|hermes|гермес|codex|кодекс|nomad|номад|память|памяти|memory|ai-decide|утилит(?:а|ы)?|gh|ffmpeg|ripgrep|محرك|المحركات|وكلاء|الوكلاء|ذاكرة|الذاكرة|mémoire|memória|memoria|harnais|moteurs|motores|ferramentas|herramientas|choisir|escolher|elegir'),
    reply: {
      ru: {
        summary: 'Гид по AI DriverPack: какие харнессы и модули выбрать',
        body: "• База: Git, Node.js 24 LTS, VS Code, Claude Code и конфиг (330 скиллов).\n• Память ИИ: 5 слоёв в ~/.ai-memory — индекс, заметки, граф, траектории и сессии; файлы JSON/JSONL и Markdown, локальный ai-decide и MCP-сервер.\n• Decision-модель ONNX (local-decision): локальная мультиязычная модель 384d прямо в ~/.claude сама подбирает к каждому запросу Claude Code нужные скиллы и заметки памяти — бесплатно, без ключей API, офлайн после разовой докачки (~135 МБ).\n• Харнессы: OpenAI Codex CLI, DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3).\n• Hermes 0.19.0 ставится изолированно в ~/.ai-driverpack/hermes и пропускается, если на компьютере уже есть Hermes. Nomad 0.21.7 — отдельный автономный агент.\n• Утилиты: uv, GitHub CLI (gh), FFmpeg, ripgrep."
      },
      en: {
        summary: 'AI DriverPack Guide: choosing harnesses & tools',
        body: "• Core: Git, Node.js 24 LTS, VS Code, Claude Code and Config (330 skills).\n• AI Memory: 5 layers in ~/.ai-memory — index, notes, graph, trajectories and sessions; JSON/JSONL and Markdown files, local ai-decide and an MCP server.\n• ONNX Decision model (local-decision): a local multilingual 384d model inside ~/.claude picks the right skills and memory notes for every Claude Code request — free, no API keys, offline after a one-time ~135 MB download.\n• Harnesses: OpenAI Codex CLI, DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3).\n• Hermes 0.19.0 is isolated in ~/.ai-driverpack/hermes and skipped if host Hermes already exists. Nomad 0.21.7 is a separate autonomous agent.\n• Utilities: uv, GitHub CLI (gh), FFmpeg, ripgrep."
      },
      ar: {
        summary: 'دليل AI DriverPack: اختيار المحركات والأدوات',
        body: "• الحزمة الأساسية: Git وNode.js 24 LTS وVS Code وClaude Code والإعدادات (330 مهارة).\n• ذاكرة الذكاء الاصطناعي: 5 طبقات في ~/.ai-memory تشمل الفهرس والملاحظات والرسم البياني ومسارات الاستدلال والجلسات؛ ملفات JSON/JSONL وMarkdown مع ai-decide المحلي وخادم MCP.\n• نموذج القرار ONNX ‏(local-decision): نموذج محلي متعدد اللغات بأبعاد 384 داخل ~/.claude يختار المهارات وملاحظات الذاكرة المناسبة لكل طلب في Claude Code — مجاناً ودون مفاتيح API ويعمل دون إنترنت بعد تنزيل لمرة واحدة (~135 ميغابايت).\n• المحركات: OpenAI Codex CLI وDeepSeek ‏(deepseek-flash / deepseek-v4-pro) وKimi ‏(kimi-k3).\n• يُثبّت Hermes 0.19.0 بشكل معزول في ~/.ai-driverpack/hermes ويُتخطى إذا كان Hermes موجوداً على الجهاز. Nomad 0.21.7 وكيل مستقل منفصل.\n• الأدوات: uv وGitHub CLI ‏(gh) وFFmpeg وripgrep."
      },
      fr: {
        summary: 'Guide AI DriverPack : quels moteurs et outils choisir',
        body: "• Base : Git, Node.js 24 LTS, VS Code, Claude Code et Config (330 compétences).\n• Mémoire IA : 5 couches dans ~/.ai-memory — index, notes, graphe, trajectoires et sessions ; fichiers JSON/JSONL et Markdown, ai-decide local et serveur MCP.\n• Modèle de décision ONNX (local-decision) : un modèle local multilingue 384d dans ~/.claude choisit les compétences et les notes de mémoire adaptées à chaque requête Claude Code — gratuit, sans clé API, hors ligne après un téléchargement unique (~135 Mo).\n• Moteurs : OpenAI Codex CLI, DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3).\n• Hermes 0.19.0 est isolé dans ~/.ai-driverpack/hermes et ignoré si Hermes existe déjà sur la machine. Nomad 0.21.7 est un agent autonome distinct.\n• Utilitaires : uv, GitHub CLI (gh), FFmpeg, ripgrep."
      },
      pt: {
        summary: 'Guia AI DriverPack: quais harnesses e ferramentas escolher',
        body: "• Base: Git, Node.js 24 LTS, VS Code, Claude Code e Config (330 habilidades).\n• Memória IA: 5 camadas em ~/.ai-memory — índice, notas, grafo, trajetórias e sessões; arquivos JSON/JSONL e Markdown, ai-decide local e servidor MCP.\n• Modelo de decisão ONNX (local-decision): um modelo local multilíngue 384d dentro de ~/.claude escolhe as habilidades e notas de memória certas para cada pedido no Claude Code — grátis, sem chaves de API, offline após um download único (~135 MB).\n• Harnesses: OpenAI Codex CLI, DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3).\n• Hermes 0.19.0 fica isolado em ~/.ai-driverpack/hermes e é ignorado se já existir Hermes no computador. Nomad 0.21.7 é um agente autônomo separado.\n• Utilitários: uv, GitHub CLI (gh), FFmpeg, ripgrep."
      },
      es: {
        summary: 'Guía AI DriverPack: qué motores y herramientas elegir',
        body: "• Base: Git, Node.js 24 LTS, VS Code, Claude Code y Config (330 habilidades).\n• Memoria IA: 5 capas en ~/.ai-memory — índice, notas, grafo, trayectorias y sesiones; archivos JSON/JSONL y Markdown, ai-decide local y servidor MCP.\n• Modelo de decisión ONNX (local-decision): un modelo local multilingüe 384d dentro de ~/.claude elige las habilidades y notas de memoria adecuadas para cada petición de Claude Code — gratis, sin claves API, sin conexión tras una descarga única (~135 MB).\n• Motores: OpenAI Codex CLI, DeepSeek (deepseek-flash / deepseek-v4-pro), Kimi (kimi-k3).\n• Hermes 0.19.0 se aísla en ~/.ai-driverpack/hermes y se omite si ya existe Hermes en el equipo. Nomad 0.21.7 es un agente autónomo independiente.\n• Utilidades: uv, GitHub CLI (gh), FFmpeg, ripgrep."
      }
    }
  },
  {
    id: 'host_safety_backups',
    re: words('затр[её]т|сломает|удалит|удалить|сохран(?:ить|ит|ятся)|бэкап|backup|safe|overwrite|existing|мои файлы|мой конфиг|настройки|\\.claude|path|безопасн(?:о|ость|ы)|обновлени[ея]|update|آمنة|إعداداتي|ملفاتي|سيستبدل|sûrs?|écraser|réglages|préservés?|sauvegarde|fichiers|seguros?|sobrescrever|configurações|arquivos|preservar|sobrescribirá|sobrescribir|configuración|archivos'),
    reply: {
      ru: {
        summary: 'Защита твоих данных и авто-обновления',
        body: "1) Конфиг дополняет ~/.claude и сохраняет существующие ключи, память, историю и проекты; перед миграцией settings.json создаётся резервная копия.\n2) Hermes 0.19.0 ставится в изолированный каталог ~/.ai-driverpack/hermes. Если найден Hermes пользователя, этот шаг пропускается (код 120) и существующая установка сохраняется.\n3) 5-слойная память хранится в ~/.ai-memory в файлах JSON/JSONL и Markdown.\n4) Decision-модель добавляет в ~/.claude/settings.json один хук UserPromptSubmit (копия settings.json.bak, остальные ключи и хуки не меняются), а личный роутер hooks/skill-router-hook.py, если он есть, не трогает."
      },
      en: {
        summary: 'Host Data Protection & Non-Destructive Updates',
        body: "1) Config adds files to ~/.claude while preserving existing keys, memory, history and projects; settings.json is backed up before migration.\n2) Hermes 0.19.0 installs into the isolated ~/.ai-driverpack/hermes directory. If host Hermes is detected, this step is skipped (code 120) and the existing installation is preserved.\n3) The 5-layer memory uses JSON/JSONL and Markdown files in ~/.ai-memory.\n4) The Decision model adds one UserPromptSubmit hook to ~/.claude/settings.json (backup settings.json.bak, other keys and hooks stay as they are) and never touches a personal hooks/skill-router-hook.py."
      },
      ar: {
        summary: 'حماية بياناتك والتحديث الآمن دون فقدان أي ملفات',
        body: "1) تضيف الإعدادات ملفات إلى ~/.claude مع الحفاظ على المفاتيح والذاكرة والسجل والمشروعات الموجودة؛ تُنسخ settings.json احتياطياً قبل الترحيل.\n2) يُثبّت Hermes 0.19.0 في المجلد المعزول ~/.ai-driverpack/hermes. إذا وُجد Hermes على الجهاز تُتخطى الخطوة بالرمز 120 ويُحفظ التثبيت الموجود.\n3) تستخدم الذاكرة ذات 5 طبقات ملفات JSON/JSONL وMarkdown في ~/.ai-memory.\n4) يضيف نموذج القرار خطافاً واحداً من نوع UserPromptSubmit إلى ~/.claude/settings.json (مع نسخة settings.json.bak ودون تغيير بقية المفاتيح والخطافات)، ولا يلمس الموجّه الخاص hooks/skill-router-hook.py إن وُجد."
      },
      fr: {
        summary: 'Protection des données hôtes et mises à jour sûres',
        body: "1) La configuration ajoute des fichiers dans ~/.claude en préservant les clés, la mémoire, l’historique et les projets ; settings.json est sauvegardé avant migration.\n2) Hermes 0.19.0 s’installe dans le dossier isolé ~/.ai-driverpack/hermes. Si Hermes existe sur la machine, cette étape est ignorée (code 120) et l’installation existante est préservée.\n3) La mémoire à 5 couches utilise des fichiers JSON/JSONL et Markdown dans ~/.ai-memory.\n4) Le modèle de décision ajoute un seul hook UserPromptSubmit à ~/.claude/settings.json (copie settings.json.bak, les autres clés et hooks restent intacts) et ne touche jamais un routeur personnel hooks/skill-router-hook.py."
      },
      pt: {
        summary: 'Proteção de dados do host e atualizações seguras',
        body: "1) A configuração adiciona arquivos em ~/.claude preservando chaves, memória, histórico e projetos existentes; settings.json recebe uma cópia de segurança antes da migração.\n2) Hermes 0.19.0 é instalado no diretório isolado ~/.ai-driverpack/hermes. Se Hermes já existir no computador, a etapa é ignorada (código 120) e a instalação existente é preservada.\n3) A memória de 5 camadas usa arquivos JSON/JSONL e Markdown em ~/.ai-memory.\n4) O modelo de decisão adiciona um único hook UserPromptSubmit a ~/.claude/settings.json (cópia settings.json.bak, as outras chaves e hooks ficam como estão) e nunca mexe num roteador pessoal hooks/skill-router-hook.py."
      },
      es: {
        summary: 'Protección de tus datos y actualizaciones seguras',
        body: "1) La configuración añade archivos en ~/.claude conservando claves, memoria, historial y proyectos existentes; se crea una copia de settings.json antes de migrarlo.\n2) Hermes 0.19.0 se instala en el directorio aislado ~/.ai-driverpack/hermes. Si ya existe Hermes en el equipo, se omite el paso (código 120) y se conserva la instalación existente.\n3) La memoria de 5 capas usa archivos JSON/JSONL y Markdown en ~/.ai-memory.\n4) El modelo de decisión añade un único hook UserPromptSubmit a ~/.claude/settings.json (copia settings.json.bak, el resto de claves y hooks no cambia) y nunca toca un enrutador personal hooks/skill-router-hook.py."
      }
    }
  },
  {
    id: 'gatekeeper_av_locks',
    re: words('gatekeeper|quarantine|карантин|поврежд[её]н(?:о)?|damaged|smartscreen|антивирус|defender|3221225477|0xc0000005|ebusy|заблокирован(?:ы|о)?|locked|charmap|pikepdf|кириллиц[аы]|русские буквы|حجر|الحجر|تالف|قفل|antivirus|quarantaine|verrouill[ée]s?|endommag[ée]|quarentena|antivírus|bloquead[oa]s?|danificad[oa]|cuarentena|dañad[oa]'),
    reply: {
      ru: {
        summary: 'Быстрое решение системных блокировок (Windows / macOS)',
        body: '• macOS «Приложение повреждено» / AppTranslocation: запускай прямо из открытого окна DMG или нажми кнопку «Исправить Gatekeeper».\n• Windows ошибка EBUSY / занят venv: закрой открытые окна VS Code / Cursor и нажми «Повторить шаг».\n• Код 3221225477 (0xC0000005): сторонний антивирус перехватил процесс распаковки — добавь папку профиля в исключения защитника на время установки.\n• Кириллица в имени пользователя Windows: установщик автоматически включает защиту путей (_linksafe) и UTF-8 для Python.'
      },
      en: {
        summary: 'System Lock, Antivirus & Gatekeeper Fixes',
        body: '• macOS "App is damaged" / AppTranslocation: run directly from the mounted DMG or click "Fix Gatekeeper".\n• Windows EBUSY / venv lock: close VS Code & Cursor windows and retry the step.\n• Exit 3221225477 (0xC0000005): third-party antivirus injected into the installer child process — temporarily pause real-time AV scanning.\n• Non-ASCII / Cyrillic user paths: handled automatically via link-safe paths and PYTHONUTF8=1.'
      },
      ar: {
        summary: 'حلول حظر النظام ومكافح الفيروسات وGatekeeper',
        body: '• في macOS عند ظهور رسالة التطبيق تالف: شغّل المثبت من نافذة DMG مباشرة أو اضغط زر إصلاح Gatekeeper.\n• في Windows عند قفل ملفات Python: أغلق نوافذ VS Code وCursor ثم أعد المحاولة.\n• خطأ 3221225477: أوقف فحص مضاد الفيروسات مؤقتاً أثناء التثبيت.'
      },
      fr: {
        summary: 'Résolution des blocages système, Antivirus et Gatekeeper',
        body: '• macOS Gatekeeper : lancez depuis le DMG monté ou cliquez sur « Corriger Gatekeeper ».\n• Windows EBUSY / venv verrouillé : fermez VS Code et Cursor puis réessayez.\n• Code 3221225477 (0xC0000005) : désactivez temporairement l’antivirus tiers pendant l’installation.'
      },
      pt: {
        summary: 'Solução de bloqueios de sistema, Antivírus e Gatekeeper',
        body: '• macOS Gatekeeper: execute direto do DMG aberto ou clique em "Corrigir Gatekeeper".\n• Windows EBUSY / venv bloqueado: feche o VS Code e o Cursor e tente novamente.\n• Código 3221225477 (0xC0000005): pause temporariamente o antivírus durante a instalação.'
      },
      es: {
        summary: 'Solución de bloqueos del sistema, Antivirus y Gatekeeper',
        body: '• macOS Gatekeeper: ejecuta desde el DMG montado o pulsa "Corregir Gatekeeper".\n• Windows EBUSY / venv bloqueado: cierra VS Code y Cursor y reintenta.\n• Código 3221225477 (0xC0000005): pausa temporalmente el antivirus de terceros durante la instalación.'
      }
    }
  }
];

function getQuickPrompts(lang) {
  const l = normLang(lang);
  return QUICK_PROMPTS[l].map((prompt) => ({
    ...prompt,
    label: l === 'ar' ? failureExplain.isolateLTR(prompt.label) : prompt.label
  }));
}

function buildReply(base, lang) {
  const clean = { ...base };
  for (const field of ['summary', 'body', 'pillLabel', 'memoryHint']) {
    if (typeof clean[field] !== 'string') continue;
    clean[field] = redactSecrets(clean[field]);
    if (field === 'memoryHint' && lang !== 'ru' && /\p{Script=Cyrillic}/u.test(clean[field])) clean[field] = '';
    if (lang === 'ar') clean[field] = failureExplain.isolateLTR(clean[field]);
  }
  const summary = clean.summary || '';
  const body = clean.body || '';
  const answer = [summary, body].filter(Boolean).join('\n\n');
  return Object.assign({}, clean, {
    answer,
    suggestedActionId: clean.actionId,
    suggestedPill: clean.pillLabel,
    quickPrompts: getQuickPrompts(lang)
  });
}

/**
 * Interactive local Nika Q&A + live log diagnostics handler.
 * @param {object} payload
 * @returns {object}
 */
function askNika(payload = {}) {
  if (!payload || typeof payload !== 'object') payload = {};
  const lang = normLang(payload.lang);
  if (!checkRateLimit()) {
    const rateMsg = {
      ru: ['Слишком много запросов подряд', 'Подожди несколько секунд перед следующим сообщением.'],
      en: ['Rate limit reached', 'Please wait a few seconds before sending another message.'],
      ar: ['تم تجاوز حد الطلبات', 'يرجى الانتظار بضع ثوانٍ قبل إرسال رسالة أخرى.'],
      fr: ['Limite de requêtes atteinte', 'Veuillez patienter quelques secondes avant le prochain message.'],
      pt: ['Limite de solicitações atingido', 'Aguarde alguns segundos antes de enviar outra mensagem.'],
      es: ['Límite de solicitudes alcanzado', 'Espera unos segundos antes de enviar otro mensaje.']
    }[lang];
    return buildReply({
      ok: false,
      severity: 'WARN',
      summary: rateMsg[0],
      body: rateMsg[1]
    }, lang);
  }

  const rawQuestion = typeof payload.question === 'string' ? payload.question.trim() : '';
  // Scrub before truncating so a credential crossing the length boundary cannot leak.
  const safeQuestion = redactSecrets(rawQuestion).slice(0, MAX_QUESTION_LEN);
  const platform = payload.platform === 'darwin' ? 'darwin' : 'win32';
  const rawLogs = Array.isArray(payload.historyLines)
    ? payload.historyLines
    : (Array.isArray(payload.recentLogs) ? payload.recentLogs : []);
  const historyLines = rawLogs
    .slice(-25)
    .map((l) => redactSecrets(l).slice(0, 500));
  const failedSteps = Array.isArray(payload.failedSteps)
    ? payload.failedSteps.slice(0, 10).map((step) => componentLabel(redactSecrets(step).slice(0, 200), lang)) : [];
  const rawStep = payload.currentStep || payload.currentStepId || '';
  const currentStep = rawStep ? componentLabel(redactSecrets(rawStep).slice(0, 60), lang) : '';
  const freeGB = typeof payload.freeGB === 'number' ? payload.freeGB : null;
  const resolvedIntent = normalizeIntent(payload.intent);
  const hasFailure = (Array.isArray(payload.failedSteps) && payload.failedSteps.length > 0) ||
    (payload.lastExitCode !== undefined && payload.lastExitCode !== null && Number(payload.lastExitCode) !== 0);

  // 1. Check if the user pasted an error line directly or asked to diagnose live logs
  const wantsDiagnose = (!safeQuestion && !resolvedIntent) ||
    resolvedIntent === 'diagnose' ||
    words('лог(?:и|а)?|ошибк[аиу]|почему упал|статус|проверь|проверить|что не так|diagnos(?:e|is|tic|tics)|check (?:live )?log|status|why did it fail|error|فحص السجل|خطأ|الحالة|journal|statut|analyser|diagnostic|erro|analisar|estado|analizar|registro|atascado|travou|bloqué').test(safeQuestion);

  const actionable = (d) => d && d.requiresRemediation && d.confidence >= 0.7;
  const specific = (e) => e.kind !== 'generic-failure' && e.kind !== 'success';
  const errorLine = words('error|failed|failure|cannot|denied|rejected|missing|unsupported|not found|no space left|user cancel(?:ed|led)|unbound variable|ошибка|не удалось|не установились|не найден|не подтвержден[ао]?|отказано|не совпал|скрепка не заработает');
  // Legacy compiler/signature rules also match tool names in successful output.
  const explainedFailure = (line, expl) => specific(expl) &&
    (!['no-prebuilt-binary', 'gatekeeper'].includes(expl.kind) || errorLine.test(line));
  const questionDiag = decision.diagnoseLogEntry(safeQuestion, [], { lang, platform });
  const questionExplanation = failureExplain.explainFailure({ rawLog: safeQuestion, lang, platform });
  const pastedFailure = actionable(questionDiag) || explainedFailure(safeQuestion, questionExplanation);

  // A healthy installation never lends its history to a diagnostic guess. A pasted
  // failure is self-contained and takes priority over older installer messages.
  const benignTokens = /fail-closed|\b0\s+errors?\b|\b0\s+failed\b|\b0\s+vulnerabilities\b|(?:removed|cleared)\s+successfully/gi;
  let bestDiag = null;
  let explanation = null;
  const candidateLines = pastedFailure ? [safeQuestion] : (hasFailure || wantsDiagnose) ? historyLines.slice().reverse() : [];
  for (const line of candidateLines) {
    if (!pastedFailure && !hasFailure && !errorLine.test(line.replace(benignTokens, ' '))) continue;
    const d = pastedFailure ? questionDiag : decision.diagnoseLogEntry(line, historyLines, { lang, platform });
    const expl = pastedFailure ? questionExplanation : failureExplain.explainFailure({ rawLog: line, platform, lang });
    if (actionable(d) || explainedFailure(line, expl)) {
      bestDiag = d;
      explanation = expl;
      break;
    }
  }
  const hasDiagMatch = actionable(bestDiag) || !!(explanation && specific(explanation));

  // Query 5-layer local troubleshooting memory (attach only high-confidence verified hits >= 0.80)
  let memoryHint = '';
  try {
    const q = actionable(bestDiag) ? bestDiag.category : (hasDiagMatch ? explanation.kind : safeQuestion);
    if (q) {
      const mem = memory.queryMemory(q, 4);
      if (mem && mem.content && Number(mem.confidence) >= 0.80 && !/out of range|empty/i.test(mem.content)) {
        memoryHint = redactSecrets(mem.content).slice(0, 220);
      }
    }
  } catch (_) {}

  // If user asked a concrete KB question (or clicked a quick chip)
  const explicitTopic = KB_TOPICS.find((topic) => topic.id === resolvedIntent);
  const topic = explicitTopic || (resolvedIntent !== 'diagnose' && !pastedFailure && (!wantsDiagnose || !hasDiagMatch)
    ? KB_TOPICS.find((candidate) => safeQuestion && candidate.re.test(safeQuestion)) : null);
  if (topic) {
    const locReply = topic.reply[lang];
    let actionId = topic.actionId;
    let pillLabel = topic.pill ? topic.pill[lang] : undefined;
    if (actionId === 'apply_system_proxy' && platform !== 'win32') {
      actionId = undefined;
      pillLabel = undefined;
    }
    return buildReply({
      ok: true,
      severity: 'INFO',
      summary: locReply.summary,
      body: locReply.body,
      actionId,
      pillLabel,
      memoryHint
    }, lang);
  }

  // 2. If System One / Failure Explainer matched an actionable issue in logs or pasted text
  if (hasDiagMatch) {
    const expl = explanation;
    const nonRetryable = expl.retryable === false;
    const copyExpl = nonRetryable ? failureExplain.explainFailure({ code: 'artifact-integrity', lang, platform }) : null;
    return buildReply({
      ok: true,
      severity: nonRetryable ? 'DIAGNOSTIC' : 'FIX_READY',
      summary: expl.summary,
      body: [
        expl.rootCause,
        Array.isArray(expl.steps) && expl.steps.length ? expl.steps.join(' ') : ''
      ].filter(Boolean).join('\n'),
      actionId: nonRetryable ? 'copy_support_report' : expl.quickActionId,
      pillLabel: nonRetryable ? (copyExpl && copyExpl.pillLabel) : expl.pillLabel,
      memoryHint
    }, lang);
  }

  // 3. Live status report when everything is clean so far
  if (wantsDiagnose || hasFailure) {
    const statusPack = {
      ru: {
        disk: (g) => ` Свободно на диске: ${g} ГБ.`,
        failedTitle: (s) => `Есть незавершённые шаги: ${s}`,
        failedBody: 'Нажми «Повторить шаг» или «Скопировать отчёт», чтобы отправить хвост журнала в @vibecodeguidebot.',
        retryPill: 'Повторить шаг',
        step: (s) => ` Сейчас выполняется шаг «${s}».`,
        okTitle: 'Критических ошибок в потоке не обнаружено',
        okBody: 'Все проверенные сигнатуры (блокировки файлов, карантин, сеть, контрольные суммы SHA-256) в норме.'
      },
      en: {
        disk: (g) => ` Free disk space: ${g} GB.`,
        failedTitle: (s) => `Steps needing attention: ${s}`,
        failedBody: 'Click "Retry step" or "Copy support report" to share the sanitized log tail with @vibecodeguidebot.',
        retryPill: 'Retry step',
        step: (s) => ` Currently running step "${s}".`,
        okTitle: 'No critical issues detected in log stream',
        okBody: 'All monitored signatures (file locks, quarantine, network, SHA-256 checksums) look healthy.'
      },
      ar: {
        disk: (g) => ` المساحة الحرة: ${g} غيغابايت.`,
        failedTitle: (s) => `خطوات تتطلب الانتباه: ${s}`,
        failedBody: 'اضغط على إعادة المحاولة أو نسخ تقرير الدعم لإرساله إلى @vibecodeguidebot.',
        retryPill: 'إعادة المحاولة',
        step: (s) => ` الخطوة الحالية: "${s}".`,
        okTitle: 'لم يتم رصد أي أخطاء حرجة في سجل التثبيت',
        okBody: 'جميع فحوصات الأمان وقفل الملفات والشبكة وبصمات SHA-256 سليمة.'
      },
      fr: {
        disk: (g) => ` Espace libre : ${g} Go.`,
        failedTitle: (s) => `Étapes nécessitant votre attention : ${s}`,
        failedBody: 'Cliquez sur « Réessayer » ou copiez le rapport d’assistance pour @vibecodeguidebot.',
        retryPill: 'Réessayer l’étape',
        step: (s) => ` Étape en cours : « ${s} ».`,
        okTitle: 'Aucune erreur critique détectée dans le journal',
        okBody: 'Toutes les vérifications (verrous, quarantaine, réseau, empreintes SHA-256) sont normales.'
      },
      pt: {
        disk: (g) => ` Espaço livre: ${g} GB.`,
        failedTitle: (s) => `Etapas que precisam de atenção: ${s}`,
        failedBody: 'Clique em "Tentar novamente" ou copie o relatório de suporte para @vibecodeguidebot.',
        retryPill: 'Tentar novamente',
        step: (s) => ` Executando agora: "${s}".`,
        okTitle: 'Nenhum erro crítico detectado no log',
        okBody: 'Todas as assinaturas monitoradas (bloqueios, quarentena, rede, SHA-256) estão normais.'
      },
      es: {
        disk: (g) => ` Espacio libre: ${g} GB.`,
        failedTitle: (s) => `Pasos que requieren atención: ${s}`,
        failedBody: 'Pulsa "Reintentar paso" o copia el informe de soporte para @vibecodeguidebot.',
        retryPill: 'Reintentar paso',
        step: (s) => ` Ejecutando paso "${s}".`,
        okTitle: 'No se detectaron errores críticos en el registro',
        okBody: 'Todas las firmas supervisadas (bloqueos, cuarentena, red, SHA-256) están en orden.'
      }
    }[lang];

    const diskNote = freeGB !== null ? statusPack.disk(freeGB) : '';
    if (hasFailure) {
      return buildReply({
        ok: true,
        severity: 'WARN',
        summary: statusPack.failedTitle(failedSteps.join(', ') || currentStep || '—'),
        body: statusPack.failedBody + diskNote,
        actionId: 'retry_step',
        pillLabel: statusPack.retryPill
      }, lang);
    }
    const stepNote = currentStep ? statusPack.step(currentStep) : '';
    return buildReply({
      ok: true,
      severity: 'INFO',
      summary: statusPack.okTitle,
      body: statusPack.okBody + stepNote + diskNote
    }, lang);
  }

  // 4. Polite fallback with helpful quick guidance
  const fallback = {
    ru: {
      summary: 'Подсказка Ники по установке',
      body: 'Я могу проверить текущий журнал ошибок, подсказать какие харнессы выбрать в AI DriverPack (Claude Code, Codex, DeepSeek, Kimi, Hermes, Nomad, 5-слойная память), помочь с VPN/прокси, карантином macOS или блокировкой файлов Windows. Выбери быструю кнопку ниже или вставь строку ошибки из терминала.'
    },
    en: {
      summary: 'Nika Setup Assistant',
      body: 'I can inspect your live installation log, explain AI DriverPack harnesses (Claude Code, Codex, DeepSeek, Kimi, Hermes, Nomad, 5-layer AI Memory), or fix VPN/proxy, macOS Gatekeeper, and Windows file-lock issues. Pick a quick prompt below or paste an error line.'
    },
    ar: {
      summary: 'مساعدة نيكا للتثبيت',
      body: 'يمكنني فحص سجل التثبيت المباشر، أو توضيح خيارات AI DriverPack، أو حل مشكلات VPN وGatekeeper وقفل الملفات. اختر زراً سريعاً أدناه أو الصق سطر الخطأ.'
    },
    fr: {
      summary: 'Assistance d’installation Nika',
      body: 'Je peux analyser le journal en direct, expliquer les moteurs AI DriverPack ou résoudre les problèmes de VPN, Gatekeeper et fichiers verrouillés. Choisissez une question rapide ou collez une erreur.'
    },
    pt: {
      summary: 'Assistente de Instalação Nika',
      body: 'Posso analisar o log ao vivo, explicar os motores do AI DriverPack ou resolver problemas de VPN, Gatekeeper e arquivos bloqueados. Escolha um botão abaixo ou cole a linha de erro.'
    },
    es: {
      summary: 'Asistente de Instalación Nika',
      body: 'Puedo revisar el registro en vivo, explicar los motores de AI DriverPack o resolver problemas de VPN, Gatekeeper y bloqueo de archivos. Elige una opción rápida o pega el error.'
    }
  }[lang];

  return buildReply({
    ok: true,
    severity: 'INFO',
    summary: fallback.summary,
    body: fallback.body,
    memoryHint
  }, lang);
}

module.exports = {
  askNika,
  getQuickPrompts,
  MAX_QUESTION_LEN
};
