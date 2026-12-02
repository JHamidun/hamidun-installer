'use strict';

/**
 * src/decision/remediation-pills.js — Remediation action pills and 6-language translations
 *
 * A pill label must say what the button really does. The renderer (src/renderer/app.js,
 * executeCopilotAction) runs a plain retry of the failed step for every actionId it has no
 * dedicated handler for (request_binary_build, request_elevation, verify_checksums,
 * retry_with_linksafe) and for switch_to_offline_mode (there is no offline installation mode).
 * Labels such as «Перейти в офлайн-режим», «Запросить права администратора» or «Проверить хеши»
 * promised actions that never happened (audit W3-10 / W4-04), so they are honest retry labels now.
 * actionIds stay unchanged: they are the contract with the renderer and the tests.
 */

const SUPPORTED_LANGS = Object.freeze(['ru', 'en', 'ar', 'fr', 'pt', 'es']);

const RETRY_STEP_LABELS = Object.freeze({
  ru: 'Повторить шаг',
  en: 'Retry step',
  fr: 'Réessayer l’étape',
  es: 'Reintentar paso',
  pt: 'Tentar novamente',
  ar: 'إعادة محاولة الخطوة'
});

const REMEDIATION_CATALOG = Object.freeze({
  file_lock: {
    actionId: 'release_file_lock',
    rootCause: 'Файлы виртуального окружения или исполняемые файлы заблокированы фоновым процессом (VS Code / антивирус).',
    rootCauses: {
      ru: 'Файлы виртуального окружения или исполняемые файлы заблокированы фоновым процессом (VS Code / антивирус).',
      en: 'Virtual environment or executable files are locked by a background process (VS Code / antivirus).',
      fr: 'Les fichiers de l’environnement virtuel ou exécutables sont verrouillés par un processus (VS Code / antivirus).',
      es: 'Los archivos del entorno virtual o ejecutables están bloqueados por un proceso en segundo plano (VS Code / antivirus).',
      pt: 'Os arquivos do ambiente virtual ou executáveis estão bloqueados por um processo em segundo plano (VS Code / antivírus).',
      ar: 'ملفات البيئة الافتراضية أو الملفات التنفيذية مقفلة بواسطة عملية في الخلفية (VS Code أو مضاد الفيروسات).'
    },
    labels: {
      ru: 'Разблокировать Python venv',
      en: 'Unlock Python venv',
      fr: 'Déverrouiller Python venv',
      es: 'Desbloquear Python venv',
      pt: 'Desbloquear Python venv',
      ar: 'إلغاء قفل Python venv'
    }
  },
  network_timeout: {
    // The renderer retries the step; the download starts again. There is no offline mode.
    actionId: 'switch_to_offline_mode',
    rootCause: 'Сетевое соединение прервалось по таймауту или сервер недоступен. Проверь интернет (и VPN, если пользуешься) и повтори скачивание.',
    rootCauses: {
      ru: 'Сетевое соединение прервалось по таймауту или сервер недоступен. Проверь интернет (и VPN, если пользуешься) и повтори скачивание.',
      en: 'The network connection timed out or the server is unreachable. Check your internet connection (and VPN, if you use one), then retry the download.',
      fr: 'La connexion réseau a expiré ou le serveur est injoignable. Vérifiez votre connexion internet (et le VPN, si vous en utilisez un), puis relancez le téléchargement.',
      es: 'La conexión de red agotó el tiempo de espera o el servidor no está disponible. Revisa tu conexión a internet (y la VPN, si la usas) y vuelve a intentar la descarga.',
      pt: 'A conexão de rede expirou ou o servidor está inacessível. Verifique sua internet (e a VPN, se usar uma) e tente baixar novamente.',
      ar: 'انتهت مهلة الاتصال بالشبكة أو أن الخادم غير متاح. تحقق من اتصالك بالإنترنت (ومن VPN إن كنت تستخدمه) ثم أعد محاولة التنزيل.'
    },
    labels: {
      ru: 'Повторить скачивание',
      en: 'Retry download',
      fr: 'Relancer le téléchargement',
      es: 'Reintentar la descarga',
      pt: 'Tentar baixar novamente',
      ar: 'إعادة محاولة التنزيل'
    }
  },
  quarantine_gatekeeper: {
    actionId: 'mac_gatekeeper_selfheal',
    rootCause: 'macOS Gatekeeper поместил приложение в карантин AppTranslocation; требуется снятие атрибута карантина.',
    rootCauses: {
      ru: 'macOS Gatekeeper поместил приложение в карантин AppTranslocation; требуется снятие атрибута карантина.',
      en: 'macOS Gatekeeper placed the app under AppTranslocation quarantine; removing the quarantine attribute is required.',
      fr: 'macOS Gatekeeper a placé l’application en quarantaine AppTranslocation ; le retrait de l’attribut est requis.',
      es: 'macOS Gatekeeper puso la aplicación en cuarentena AppTranslocation; se requiere quitar el atributo de cuarentena.',
      pt: 'O macOS Gatekeeper colocou o aplicativo em quarentena AppTranslocation; é necessário remover o atributo.',
      ar: 'وضع macOS Gatekeeper التطبيق في حجر AppTranslocation؛ يلزم إزالة سمة الحجر الصحي.'
    },
    labels: {
      ru: 'Исправить Gatekeeper',
      en: 'Fix Gatekeeper',
      fr: 'Corriger Gatekeeper',
      es: 'Corregir Gatekeeper',
      pt: 'Corrigir Gatekeeper',
      ar: 'إصلاح Gatekeeper'
    }
  },
  // Not a canonical category: a pill key for "macOS could not verify the signature of the program
  // being installed" (Cursor, Handy…). It is about a third-party app, NOT about our own DMG, so the
  // button is a plain retry and never the self-heal of the installer image (audit W4-03).
  signature_check: {
    actionId: 'retry_step',
    rootCause: 'macOS не смогла подтвердить подпись устанавливаемой программы — чаще всего серверы Apple недоступны из этой сети. Включи VPN или смени сеть и повтори шаг.',
    rootCauses: {
      ru: 'macOS не смогла подтвердить подпись устанавливаемой программы — чаще всего серверы Apple недоступны из этой сети. Включи VPN или смени сеть и повтори шаг.',
      en: 'macOS could not verify the signature of the program being installed — usually Apple’s servers are unreachable from this network. Turn on a VPN or switch networks, then retry the step.',
      fr: 'macOS n’a pas pu vérifier la signature du programme installé — le plus souvent, les serveurs d’Apple sont injoignables depuis ce réseau. Activez un VPN ou changez de réseau, puis réessayez l’étape.',
      es: 'macOS no pudo verificar la firma del programa que se instala; normalmente los servidores de Apple no son accesibles desde esta red. Activa una VPN o cambia de red y reintenta el paso.',
      pt: 'O macOS não conseguiu verificar a assinatura do programa que está sendo instalado — geralmente os servidores da Apple estão inacessíveis nesta rede. Ative uma VPN ou troque de rede e tente novamente.',
      ar: 'تعذّر على macOS التحقق من توقيع البرنامج الجاري تثبيته — غالباً لأن خوادم Apple غير متاحة من هذه الشبكة. فعّل VPN أو غيّر الشبكة ثم أعد محاولة الخطوة.'
    },
    labels: RETRY_STEP_LABELS
  },
  dependency_missing: {
    // No handler in the renderer: the button retries the step, so it is labelled as a retry.
    actionId: 'request_binary_build',
    rootCause: 'В операционной системе отсутствует системный компилятор C++/Rust или системный рантайм.',
    rootCauses: {
      ru: 'В операционной системе отсутствует системный компилятор C++/Rust или системный рантайм.',
      en: 'System C++/Rust compiler or native runtime is missing on this machine.',
      fr: 'Le compilateur système C++/Rust ou le runtime natif est absent sur cette machine.',
      es: 'Falta el compilador del sistema C++/Rust o el tiempo de ejecución nativo en este equipo.',
      pt: 'O compilador C++/Rust do sistema ou o runtime nativo está ausente nesta máquina.',
      ar: 'مترجم النظام C++/Rust أو بيئة التشغيل الأساسية غير متوفرة على هذا الجهاز.'
    },
    labels: RETRY_STEP_LABELS
  },
  path_encoding: {
    // The NTFS-junction helper was never wired in and has been removed (audit L-16): no junction is
    // created, the button retries the step.
    actionId: 'retry_with_linksafe',
    rootCause: 'Путь к профилю пользователя содержит кириллицу или пробелы, а часть инструментов (Python, node-gyp) с такими путями работает с ошибками.',
    rootCauses: {
      ru: 'Путь к профилю пользователя содержит кириллицу или пробелы, а часть инструментов (Python, node-gyp) с такими путями работает с ошибками.',
      en: 'The user profile path contains non-ASCII characters or spaces, and some tools (Python, node-gyp) fail on such paths.',
      fr: 'Le chemin du profil utilisateur contient des caractères non ASCII ou des espaces, et certains outils (Python, node-gyp) échouent avec de tels chemins.',
      es: 'La ruta del perfil de usuario contiene caracteres no ASCII o espacios, y algunas herramientas (Python, node-gyp) fallan con esas rutas.',
      pt: 'O caminho do perfil do usuário contém caracteres não ASCII ou espaços, e algumas ferramentas (Python, node-gyp) falham com esses caminhos.',
      ar: 'يحتوي مسار ملف تعريف المستخدم على أحرف غير لاتينية أو مسافات، وبعض الأدوات (Python وnode-gyp) تفشل مع مثل هذه المسارات.'
    },
    labels: RETRY_STEP_LABELS
  },
  permission_denied: {
    // On Windows the installer already runs as administrator; access is usually denied because
    // an antivirus or an open program holds the file. The button retries the step.
    actionId: 'request_elevation',
    rootCause: 'Отказано в доступе к файлу или папке: чаще всего файл держит антивирус или открытая программа. Закрой лишние программы и повтори шаг.',
    rootCauses: {
      ru: 'Отказано в доступе к файлу или папке: чаще всего файл держит антивирус или открытая программа. Закрой лишние программы и повтори шаг.',
      en: 'Access to a file or folder was denied — most often an antivirus or an open program is holding the file. Close other programs and retry the step.',
      fr: 'L’accès à un fichier ou à un dossier a été refusé — le plus souvent, un antivirus ou un programme ouvert retient le fichier. Fermez les autres programmes et réessayez l’étape.',
      es: 'Se denegó el acceso a un archivo o carpeta; casi siempre un antivirus o un programa abierto está usando el archivo. Cierra los demás programas y reintenta el paso.',
      pt: 'O acesso a um arquivo ou pasta foi negado — geralmente um antivírus ou um programa aberto está usando o arquivo. Feche outros programas e tente novamente.',
      ar: 'تم رفض الوصول إلى ملف أو مجلد — غالباً لأن برنامج مكافحة الفيروسات أو برنامجاً مفتوحاً يستخدم الملف. أغلق البرامج الأخرى ثم أعد محاولة الخطوة.'
    },
    labels: RETRY_STEP_LABELS
  },
  integrity_error: {
    // No checksum tool behind the button: it retries the step (a fresh download for components
    // fetched from the CDN; a bundled file that fails verification will fail again — then the
    // support report is the way forward).
    actionId: 'verify_checksums',
    rootCause: 'Контрольная сумма файла не совпала с эталоном — установщик намеренно не запускает такой файл.',
    rootCauses: {
      ru: 'Контрольная сумма файла не совпала с эталоном — установщик намеренно не запускает такой файл.',
      en: 'The file’s SHA-256 checksum did not match the trusted manifest, so the installer deliberately does not run it.',
      fr: 'L’empreinte SHA-256 du fichier ne correspond pas au manifeste de confiance : l’installateur refuse volontairement de l’exécuter.',
      es: 'La suma SHA-256 del archivo no coincide con el manifiesto de confianza, por eso el instalador no lo ejecuta a propósito.',
      pt: 'O hash SHA-256 do arquivo não corresponde ao manifesto confiável, por isso o instalador deliberadamente não o executa.',
      ar: 'بصمة SHA-256 للملف لا تطابق البيان المعتمد، لذلك يمتنع المثبت عمداً عن تشغيله.'
    },
    labels: RETRY_STEP_LABELS
  },
  configuration_error: {
    actionId: 'open_settings',
    rootCause: 'Конфигурация харнесса не содержит обязательного API ключа или параметров.',
    rootCauses: {
      ru: 'Конфигурация харнесса не содержит обязательного API ключа или параметров.',
      en: 'Harness configuration is missing a required API key or endpoint setting.',
      fr: 'La configuration du harnais ne contient pas la clé API ou les paramètres requis.',
      es: 'A la configuración del motor le falta una clave API o parámetro obligatorio.',
      pt: 'A configuração do harness não contém a chave de API ou parâmetros obrigatórios.',
      ar: 'تفتقر إعدادات المحرك إلى مفتاح API المطلوب أو عنوان الاتصال.'
    },
    labels: {
      ru: 'Настроить API-ключ',
      en: 'Configure API key',
      fr: 'Configurer la clé API',
      es: 'Configurar clave API',
      pt: 'Configurar chave de API',
      ar: 'تكوين مفتاح API'
    }
  }
});

const hasOwn = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Normalizes a UI language to one of the six supported codes (anything else → 'ru').
 * Only own keys are honoured, so values like 'constructor' or '__proto__' never reach a lookup.
 * @param {*} lang
 * @returns {'ru'|'en'|'ar'|'fr'|'pt'|'es'}
 */
function normalizePillLang(lang) {
  const l = typeof lang === 'string' ? lang.trim().slice(0, 2).toLowerCase() : '';
  return SUPPORTED_LANGS.includes(l) ? l : 'ru';
}

/**
 * @param {string} key  canonical category or pill key (e.g. 'signature_check')
 * @param {string} [lang='ru']
 * @returns {{actionId: string, label: string, rootCause: string} | null}
 */
function getRemediationPill(key, lang = 'ru') {
  if (typeof key !== 'string' || !hasOwn(REMEDIATION_CATALOG, key)) return null;
  const item = REMEDIATION_CATALOG[key];
  const targetLang = normalizePillLang(lang);
  const label = hasOwn(item.labels, targetLang) ? item.labels[targetLang] : item.labels.ru;
  const rootCause = hasOwn(item.rootCauses, targetLang) ? item.rootCauses[targetLang] : item.rootCause;
  return {
    actionId: item.actionId,
    label: typeof label === 'string' ? label : item.labels.ru,
    rootCause: typeof rootCause === 'string' ? rootCause : item.rootCause
  };
}

module.exports = {
  REMEDIATION_CATALOG,
  RETRY_STEP_LABELS,
  SUPPORTED_LANGS,
  normalizePillLang,
  getRemediationPill
};
