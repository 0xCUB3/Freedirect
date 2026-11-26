'use strict'

const api = globalThis.chrome ?? globalThis.browser
const RULE_ID_BASE = 1000
const SESSION_RULE_ID_BASE = 900000
const MAX_RULES = 5000
const DNR_REMOVE_CHUNK_SIZE = 400
const HEALTH_TIMEOUT_MS = 6000
const BEST_INSTANCE_HEALTH_TIMEOUT_MS = 2500
const BEST_INSTANCE_CONCURRENCY = 8
const INSTANCE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const INSTANCE_SNAPSHOT_PATH = 'instances.json'
const INSTANCE_SOURCES = [
  'https://raw.githubusercontent.com/libredirect/instances/main/data.json',
  'https://codeberg.org/LibRedirect/instances/raw/branch/main/data.json'
]
const DEFAULT_FARSIDE_BASE_URL = 'https://farside.link'
const FARSIDE_LOAD_FALLBACK_MS = 45000
const FARSIDE_ERROR_FALLBACK_MS = 8000
const FARSIDE_FRONTEND_MAP = {
  invidious: 'invidious', piped: 'piped', redlib: 'redlib', libreddit: 'libreddit',
  nitter: 'nitter', proxigram: 'proxigram', scribe: 'scribe', wikiless: 'wikiless',
  libremdb: 'libremdb', breezeWiki: 'breezewiki', rimgo: 'rimgo', searxng: 'searxng',
  whoogle: 'whoogle', proxiTok: 'proxitok', simplyTranslate: 'simplytranslate',
  lingva: 'lingva', quetre: 'quetre', gothub: 'gothub',
  anonymousOverflow: 'anonymousoverflow', dumb: 'dumb'
}
const FARSIDE_SERVICE_IDS = Object.fromEntries(Object.entries(FARSIDE_FRONTEND_MAP).map(([k, v]) => [v, k]))
const TOOLBAR_ICONS = {
  active: { 16: 'images/toolbar-blue-16.png', 32: 'images/toolbar-blue-32.png', 48: 'images/toolbar-blue-48.png', 128: 'images/toolbar-blue-128.png' },
  inactive: { 16: 'images/toolbar-gray-16.png', 32: 'images/toolbar-gray-32.png', 48: 'images/toolbar-gray-48.png', 128: 'images/toolbar-gray-128.png' }
}
const SYNC_PUSH_DEBOUNCE_MS = 600
const SYNC_POLL_INTERVAL_MIN = 5
const NATIVE_APP_ID = 'app.freedirect.Freedirect'
const PROMISE_STYLE_API = Boolean(globalThis.browser) && api === globalThis.browser

let bundledInstancesLoaded = false
let publicInstanceRefreshStarted = false
let syncPushTimer = null
let suppressLocalDirty = false
let syncMetaCache = null
let syncOperationQueue = Promise.resolve()
let stateWriteQueue = Promise.resolve()
let ruleRebuildQueue = Promise.resolve()
let ruleRebuildGeneration = 0
let menusCreated = false
let menusCreating = null
const tabLastGoodUrls = new Map()
const recentNavigationRedirects = new Map()
const pendingFarsideFallbacks = new Map()
const liftedRuleRestore = new Map()

const lastRuntimeError = () => api?.runtime?.lastError?.message
const localized = (key, fallback) => api.i18n?.getMessage(key) || fallback
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function apiTabsUpdate(tabId, properties) {
  if (!api.tabs?.update) throw new Error('tabs.update unavailable')
  const result = api.tabs.update(tabId, properties)
  if (result?.then) await result
}

function callApi(target, method, ...args) {
  if (!target?.[method]) return Promise.reject(new Error(`${method} unavailable`))
  if (PROMISE_STYLE_API) {
    try {
      const result = target[method](...args)
      return result?.then ? result : Promise.resolve(result)
    } catch (error) {
      return Promise.reject(error)
    }
  }
  return new Promise((resolve, reject) => {
    try {
      target[method](...args, (...values) => {
        const error = lastRuntimeError()
        if (error) reject(new Error(error))
        else resolve(values.length > 1 ? values : values[0])
      })
    } catch (error) {
      reject(error)
    }
  })
}

const storageGet = keys => callApi(api.storage.local, 'get', keys)
const storageSet = value => callApi(api.storage.local, 'set', value)

function hostRule(hosts, suffix, path, priority = 10) {
  const escaped = hosts.map(escapeRegex)
  const shifted = path.replace(/\$(\d+)/g, (_, i) => `$${Number(i) + 1}`)
  return {
    source: `^https?://(${escaped.join('|')})${suffix}`,
    path: shifted,
    priority,
    dnrRules: escaped.map(host => ({ source: `^https?://${host}${suffix}`, path, priority }))
  }
}

function googleMapsRule(pathRegex, pathTemplate, priority = 20) {
  const shifted = pathTemplate.replace(/\$(\d+)/g, (_, i) => `$${Number(i) + 1}`)
  return {
    source: `^https?://(www\\.|maps\\.)?google\\.[^/]+${pathRegex}`,
    path: shifted,
    priority,
    dnrRules: ['', 'www\\.', 'maps\\.'].map(prefix => ({
      source: `^https?://${prefix}google\\.[^/]+${pathRegex}`,
      path: pathTemplate,
      priority
    }))
  }
}

function simpleService(name, originalHosts, defaultFrontend, frontendName, instances) {
  const hosts = Array.from(new Set(originalHosts.map(host => host.replace(/^www\./, ''))))
  return {
    name,
    confidence: 'starter',
    originalHosts,
    defaultFrontend,
    frontends: { [defaultFrontend]: { name: frontendName, instances } },
    rules: hosts.map(host => ({ source: `^https?://(www\\.)?${escapeRegex(host)}/?(.*)`, path: '/$2' }))
  }
}

const PROFILES = {
  balanced: { name: 'Balanced', enabledServices: ['youtube', 'reddit', 'twitter', 'instagram', 'search'] },
  strict: { name: 'Strict', enabledServices: 'all' },
  manual: { name: 'Manual' }
}

const YT_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com']
const YT_APP_RULES = [
  { source: '^https?://(www\\.|m\\.)?youtube\\.com/watch\\?v=([^?&#/]+)(.*)', path: 'https://www.youtube.com/watch?v=$2$3' },
  { source: '^https?://youtu\\.be/([^?&#/]+)(.*)', path: 'https://youtu.be/$1$2' },
  { source: '^https?://(www\\.|m\\.)?youtube\\.com/(.*)', path: 'https://www.youtube.com/$2' },
  { source: '^https?://(www\\.)?youtube-nocookie\\.com/embed/([^?&#/]+)(.*)', path: 'https://www.youtube.com/embed/$2$3' }
]

const SERVICE_CATALOG = {
  youtube: {
    name: 'YouTube', confidence: 'high',
    originalHosts: [...YT_HOSTS, 'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com'],
    defaultFrontend: 'invidious',
    frontends: {
      invidious: {
        name: 'Invidious',
        instances: ['https://inv.thepixora.com', 'https://yt.chocolatemoo53.com', 'https://invidious.tiekoetter.com', 'https://inv.nadeko.net', 'https://invidious.nerdvpn.de'],
        rules: [
          hostRule(YT_HOSTS, '/watch\\?v=([^?&#/]+)(.*)', '/watch?v=$1$2&local=false', 20),
          { source: '^https?://youtu\\.be/([^?&#/]+)\\?([^#]+)(.*)', path: '/watch?v=$1&$2$3&local=false', priority: 25 },
          { source: '^https?://youtu\\.be/([^?&#/]+)(.*)', path: '/watch?v=$1$2&local=false', priority: 20 },
          hostRule(YT_HOSTS, '/(.*)', '/$1'),
          { source: '^https?://(www\\.)?youtube-nocookie\\.com/embed/([^?&#/]+)(.*)', path: '/embed/$2' }
        ]
      },
      piped: { name: 'Piped', instances: ['https://piped.video', 'https://cf.piped.video', 'https://do.piped.video', 'https://piped.private.coffee', 'https://piped.ducks.party', 'https://piped.adminforge.de', 'https://adminforge.de'] },
      freetube: { name: 'FreeTube', instances: ['freetube://'], appProtocol: true, rules: YT_APP_RULES },
      materialious: {
        name: 'Materialious', instances: ['materialious://'], appProtocol: true,
        rules: [
          { source: '^https?://(www\\.|m\\.)?youtube\\.com/watch\\?v=([^?&#/]+)(.*)', path: 'watch/$2' },
          { source: '^https?://(www\\.|m\\.)?youtube\\.com/watch\\?[^#]*&v=([^?&#/]+)(.*)', path: 'watch/$2' },
          { source: '^https?://youtu\\.be/([^?&#/]+)(.*)', path: 'watch/$1' },
          { source: '^https?://(www\\.|m\\.)?youtube\\.com/shorts/([^?&#/]+)(.*)', path: 'watch/$2' },
          { source: '^https?://(www\\.)?youtube-nocookie\\.com/embed/([^?&#/]+)(.*)', path: 'watch/$2' }
        ]
      },
      yattee: { name: 'Yattee', instances: ['yattee://'], appProtocol: true, rules: YT_APP_RULES }
    },
    rules: [
      { source: '^https?://(www\\.|m\\.)?youtube\\.com/(.*)', path: '/$2' },
      { source: '^https?://youtu\\.be/([^?&#/]+)\\?([^#]+)(.*)', path: '/watch?v=$1&$2$3', priority: 25 },
      { source: '^https?://youtu\\.be/([^?&#/]+)(.*)', path: '/watch?v=$1$2', priority: 20 },
      { source: '^https?://(www\\.)?youtube-nocookie\\.com/embed/([^?&#/]+)(.*)', path: '/embed/$2' }
    ]
  },
  reddit: {
    name: 'Reddit', confidence: 'high',
    originalHosts: ['reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com', 'm.reddit.com', 'redd.it'],
    defaultFrontend: 'redlib',
    frontends: {
      redlib: { name: 'Redlib', instances: ['https://safereddit.com', 'https://redlib.reallyaweso.me', 'https://redlib.hbubli.cc', 'https://redlib.utilibre.org'] },
      libreddit: { name: 'Libreddit', instances: ['https://libreddit.projectsegfau.lt'] }
    },
    rules: [
      hostRule(['reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com', 'm.reddit.com'], '/(.*)', '/$1'),
      { source: '^https?://redd\\.it/(.*)', path: '/$1' }
    ]
  },
  twitter: {
    name: 'X / Twitter', confidence: 'high',
    originalHosts: ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'],
    defaultFrontend: 'nitter',
    frontends: { nitter: { name: 'Nitter-compatible', instances: ['https://nitter.net', 'https://nitter.tiekoetter.com', 'https://nitter.kareem.one', 'https://xcancel.com'] } },
    rules: [hostRule(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'], '/(.*)', '/$1')]
  },
  instagram: {
    name: 'Instagram', confidence: 'high',
    originalHosts: ['instagram.com', 'www.instagram.com'],
    defaultFrontend: 'imginn',
    frontends: {
      kittygram: { name: 'kittygram', instances: ['https://kittygr.am', 'https://kittygram.irelephant.net', 'https://kittygram.kareem.one', 'https://kittygram.nadeko.net'] },
      imginn: { name: 'Imginn', instances: ['https://imginn.com'] },
      proxigram: { name: 'Proxigram', instances: ['https://ig.opnxng.com', 'https://proxigram.lunar.icu', 'https://gram.whatever.social', 'https://ig.snine.nl', 'https://proxigram.privacyredirect.com'] }
    },
    rules: [{ source: '^https?://(www\\.)?instagram\\.com/(.*)', path: '/$2' }]
  },
  tiktok: {
    name: 'TikTok', confidence: 'high',
    originalHosts: ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'],
    defaultFrontend: 'proxiTok',
    frontends: { proxiTok: { name: 'ProxiTok', instances: ['https://tok.habedieeh.re', 'https://tok.adminforge.de', 'https://cringe.seitan-ayoub.lol', 'https://proxitok.r4fo.com'] } },
    rules: [hostRule(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'], '/(.*)', '/$1')]
  },
  search: {
    name: 'Google Search', confidence: 'high',
    originalHosts: ['google.com', 'www.google.com'],
    defaultFrontend: 'searxng',
    frontends: {
      searxng: { name: 'SearXNG', instances: ['https://search.sapti.me', 'https://searx.be'] },
      whoogle: { name: 'Whoogle', instances: ['https://whoogle.dcs0.hu'] },
      librex: { name: 'LibreX', instances: ['https://librex.beparanoid.de'] }
    },
    rules: [{ source: '^https?://(www\\.)?google\\.[^/]+/search\\?(.+)', path: '/search?$2' }]
  },
  maps: {
    name: 'Google Maps', confidence: 'high',
    originalHosts: ['maps.google.com', 'www.google.com', 'google.com'],
    defaultFrontend: 'osm',
    frontends: {
      osm: { name: 'OpenStreetMap', instances: ['https://www.openstreetmap.org'] },
      appleMaps: {
        name: 'Apple Maps', instances: ['https://maps.apple.com'],
        rules: [
          googleMapsRule('/maps/dir//([^/?&#]+)/@(-?[0-9.]+),(-?[0-9.]+).*', '/?daddr=$1&sll=$2,$3', 30),
          googleMapsRule('/maps/dir//([^/?&#]+)/data=[^#]*!1d(-?[0-9.]+)!2d(-?[0-9.]+).*', '/?daddr=$1&sll=$3,$2', 29),
          googleMapsRule('/maps/dir/([^/?&#]+)/([^/?&#]+)/@(-?[0-9.]+),(-?[0-9.]+).*', '/?saddr=$1&daddr=$2&sll=$3,$4', 30),
          googleMapsRule('/maps/dir/[^#]*[?&]origin=([^&#]+)[^#]*&destination=([^&#]+).*', '/?saddr=$1&daddr=$2', 30),
          googleMapsRule('/maps[^#]*[?&]saddr=([^&#]+)[^#]*&daddr=([^&#]+).*', '/?saddr=$1&daddr=$2', 30),
          googleMapsRule('/maps/place/([^/?&#]+)/@(-?[0-9.]+),(-?[0-9.]+).*', '/?q=$1&ll=$2,$3', 28),
          googleMapsRule('/maps/place/([^/?&#]+)/data=[^#]*!3d(-?[0-9.]+)!4d(-?[0-9.]+).*', '/?q=$1&ll=$2,$3', 27),
          { source: '^https?://maps\\.google\\.[^/]+/place/([^/?&#]+)/@(-?[0-9.]+),(-?[0-9.]+).*', path: '/?q=$1&ll=$2,$3', priority: 28 },
          googleMapsRule('/maps/search/[^#]*[?&]query=([^&#]+).*', '/?q=$1', 28),
          googleMapsRule('/maps/search/([^/?&#]+)/@(-?[0-9.]+),(-?[0-9.]+).*', '/?q=$1&sll=$2,$3', 26),
          { source: '^https?://maps\\.google\\.[^/]+/search/([^/?&#]+)/@(-?[0-9.]+),(-?[0-9.]+).*', path: '/?q=$1&sll=$2,$3', priority: 26 },
          googleMapsRule('/maps/dir//([^/?&#]+).*', '/?daddr=$1', 25),
          googleMapsRule('/maps/dir/([^/?&#]+)/([^/?&#]+).*', '/?saddr=$1&daddr=$2', 25),
          googleMapsRule('/maps/dir/[^#]*[?&]destination=([^&#]+).*', '/?daddr=$1', 25),
          googleMapsRule('/maps[^#]*[?&]daddr=([^&#]+).*', '/?daddr=$1', 25),
          googleMapsRule('/maps/place/([^/?&#]+).*', '/?q=$1', 22),
          { source: '^https?://maps\\.google\\.[^/]+/place/([^/?&#]+).*', path: '/?q=$1', priority: 22 },
          googleMapsRule('/maps/search/([^/?&#]+).*', '/?q=$1', 20),
          { source: '^https?://maps\\.google\\.[^/]+/search/([^/?&#]+).*', path: '/?q=$1', priority: 20 },
          googleMapsRule('/maps[^#]*[?&]q=([^&#]+).*', '/?q=$1', 20),
          googleMapsRule('/maps/@(-?[0-9.]+),(-?[0-9.]+).*', '/?ll=$1,$2', 20),
          { source: '^https?://maps\\.google\\.[^/]+/@(-?[0-9.]+),(-?[0-9.]+).*', path: '/?ll=$1,$2', priority: 20 },
          { source: '^https?://maps\\.google\\.[^/]+/(.*)', path: '/?q=$1', priority: 10 },
          googleMapsRule('/maps/(.*)', '/?q=$1', 10)
        ]
      }
    },
    rules: [
      { source: '^https?://maps\\.google\\.[^/]+/(.*)', path: '/search?query=$1' },
      { source: '^https?://(www\\.)?google\\.[^/]+/maps/(.*)', path: '/search?query=$2' }
    ]
  },
  medium: {
    name: 'Medium', confidence: 'high',
    originalHosts: ['medium.com', 'www.medium.com'],
    defaultFrontend: 'scribe',
    frontends: {
      scribe: { name: 'Scribe', instances: ['https://scribe.rip', 'https://scribe.nixnet.services', 'https://scribe.rawbit.ninja'] },
      freedium: { name: 'Freedium', instances: ['https://freedium.cfd'] }
    },
    rules: [{ source: '^https?://(www\\.)?medium\\.com/(.*)', path: '/$2' }]
  },
  wikipedia: {
    name: 'Wikipedia', confidence: 'high',
    originalHosts: ['wikipedia.org', 'www.wikipedia.org', 'm.wikipedia.org'],
    defaultFrontend: 'wikiless',
    frontends: { wikiless: { name: 'Wikiless', instances: ['https://wikiless.org', 'https://wikiless.tiekoetter.com', 'https://wiki.adminforge.de'] } },
    rules: [
      { source: '^https?://([a-z-]+)\\.m\\.wikipedia\\.org/wiki/(.*)', path: '/wiki/$2', priority: 15 },
      { source: '^https?://([a-z-]+)\\.wikipedia\\.org/wiki/(.*)', path: '/wiki/$2' }
    ]
  },
  imdb: {
    name: 'IMDb', confidence: 'high',
    originalHosts: ['imdb.com', 'www.imdb.com', 'm.imdb.com'],
    defaultFrontend: 'libremdb',
    frontends: { libremdb: { name: 'libremdb', instances: ['https://lmdb.hostux.net', 'https://d.opnxng.com', 'https://libremdb.r4fo.com'] } },
    rules: [hostRule(['imdb.com', 'www.imdb.com', 'm.imdb.com'], '/(.*)', '/$1')]
  },
  fandom: {
    name: 'Fandom', confidence: 'high',
    originalHosts: ['fandom.com', 'www.fandom.com'],
    sampleUrl: 'https://minecraft.fandom.com/wiki/Minecraft_Wiki',
    defaultFrontend: 'breezeWiki',
    frontends: { breezeWiki: { name: 'BreezeWiki', instances: ['https://breezewiki.com', 'https://breezewiki.pussthecat.org', 'https://breeze.mint.lgbt'] } },
    rules: [{ source: '^https?://([^./]+)\\.fandom\\.com/wiki/(.*)', path: '/$1/wiki/$2' }]
  }
}

const STARTER_SERVICES = [
  ['youtubeMusic', 'YouTube Music', ['music.youtube.com'], 'hyperpipe', 'Hyperpipe', ['https://hyperpipe.surge.sh']],
  ['chatGpt', 'ChatGPT', ['chatgpt.com', 'chat.openai.com'], 'duckDuckGoAiChat', 'DuckDuckGo AI Chat', ['https://duck.ai']],
  ['bluesky', 'Bluesky', ['bsky.app', 'www.bsky.app'], 'skyview', 'Skyview', ['https://skyview.social']],
  ['tumblr', 'Tumblr', ['tumblr.com', 'www.tumblr.com'], 'priviblur', 'Priviblur', ['https://pb.bloat.cat', 'https://priviblur.canine.tools', 'https://priviblur.pussthecat.org']],
  ['twitch', 'Twitch', ['twitch.tv', 'www.twitch.tv', 'm.twitch.tv'], 'safetwitch', 'SafeTwitch', ['https://ttv.vern.cc', 'https://twitch.sudovanilla.org', 'https://safetwitch.adminforge.de']],
  ['pixiv', 'Pixiv', ['pixiv.net', 'www.pixiv.net'], 'pixivFe', 'PixivFE', ['https://pixivfe.darkness.services', 'https://pixiv.perennialte.ch']],
  ['imgur', 'Imgur', ['imgur.com', 'www.imgur.com', 'i.imgur.com'], 'rimgo', 'Rimgo', ['https://rimgo.hostux.net', 'https://rimgo.ducks.party', 'https://rmgur.com']],
  ['pinterest', 'Pinterest', ['pinterest.com', 'www.pinterest.com'], 'binternet', 'Binternet', ['https://bn.bloat.cat', 'https://bn.opnxng.com', 'https://binternet.privacyredirect.com']],
  ['soundcloud', 'SoundCloud', ['soundcloud.com', 'www.soundcloud.com'], 'tuboSoundcloud', 'Tubo', ['https://tubo.reallyaweso.me']],
  ['bandcamp', 'Bandcamp', ['bandcamp.com', 'www.bandcamp.com'], 'tent', 'Tent', ['https://tent.sny.sh']],
  ['genius', 'Genius', ['genius.com', 'www.genius.com'], 'dumb', 'Dumb', ['https://dm.vern.cc']],
  ['quora', 'Quora', ['quora.com', 'www.quora.com'], 'quetre', 'Quetre', ['https://quetre.iket.me']],
  ['github', 'GitHub', ['github.com', 'www.github.com'], 'gothub', 'GotHub', ['https://gh.vern.cc']],
  ['gitlab', 'GitLab', ['gitlab.com', 'www.gitlab.com'], 'laboratory', 'Laboratory', ['https://lab.vern.cc']],
  ['stackOverflow', 'Stack Overflow', ['stackoverflow.com', 'www.stackoverflow.com', 'stackexchange.com'], 'anonymousOverflow', 'AnonymousOverflow', ['https://overflow.adminforge.de', 'https://overflow.hostux.net', 'https://overflow.projectsegfau.lt']],
  ['reuters', 'Reuters', ['reuters.com', 'www.reuters.com'], 'neuters', 'Neuters', ['https://nu.vern.cc']],
  ['snopes', 'Snopes', ['snopes.com', 'www.snopes.com'], 'suds', 'Suds', ['https://sd.vern.cc']],
  ['ifunny', 'iFunny', ['ifunny.co', 'www.ifunny.co'], 'unfunny', 'Unfunny', ['https://uf.vern.cc']],
  ['tenor', 'Tenor', ['tenor.com', 'www.tenor.com'], 'soprano', 'Soprano', ['https://sp.vern.cc']],
  ['knowyourmeme', 'Know Your Meme', ['knowyourmeme.com', 'www.knowyourmeme.com'], 'meme', 'Meme', ['https://meme.vern.cc']],
  ['urbanDictionary', 'Urban Dictionary', ['urbandictionary.com', 'www.urbandictionary.com'], 'ruralDictionary', 'Rural Dictionary', ['https://rd.vern.cc']],
  ['goodreads', 'Goodreads', ['goodreads.com', 'www.goodreads.com'], 'biblioReads', 'BiblioReads', ['https://biblioreads.eu.org', 'https://biblioreads.mooo.com', 'https://read.seitan-ayoub.lol']],
  ['wolframAlpha', 'WolframAlpha', ['wolframalpha.com', 'www.wolframalpha.com'], 'wolfreeAlpha', 'WolfreeAlpha', ['https://wolfreealpha.gitlab.io']],
  ['instructables', 'Instructables', ['instructables.com', 'www.instructables.com'], 'structables', 'Structables', ['https://structables.private.coffee']],
  ['waybackMachine', 'Wayback Machine', ['web.archive.org'], 'waybackClassic', 'Wayback Classic', ['https://web.archive.org']],
  ['pastebin', 'Pastebin', ['pastebin.com', 'www.pastebin.com'], 'pasted', 'Pasted', ['https://pasted.drakeerv.com']],
  ['translate', 'Google Translate', ['translate.google.com'], 'simplyTranslate', 'SimplyTranslate', ['https://simplytranslate.org']],
  ['googleLens', 'Google Lens', ['lens.google.com'], 'rens', 'Rens', ['https://lens.vern.cc']],
  ['meet', 'Google Meet', ['meet.google.com'], 'jitsi', 'Jitsi Meet', ['https://meet.jit.si']],
  ['sendFiles', 'Send Files', ['send.firefox.com'], 'send', 'Send', ['https://send.vis.ee']],
  ['textStorage', 'Text Storage', ['paste.mozilla.org', 'hastebin.com'], 'privateBin', 'PrivateBin', ['https://privatebin.net']],
  ['office', 'Office', ['office.com', 'www.office.com'], 'cryptPad', 'CryptPad', ['https://cryptpad.fr']],
  ['ultimateGuitar', 'Ultimate Guitar', ['ultimate-guitar.com', 'www.ultimate-guitar.com'], 'freetar', 'Freetar', ['https://freetar.de']],
  ['baiduTieba', 'Baidu Tieba', ['tieba.baidu.com'], 'ratAintTieba', 'RatAintTieba', ['https://rat.vern.cc']],
  ['threads', 'Threads', ['threads.net', 'www.threads.net'], 'shoelace', 'Shoelace', ['https://shoelace.vern.cc']],
  ['deviantArt', 'DeviantArt', ['deviantart.com', 'www.deviantart.com'], 'skunkyArt', 'SkunkyArt', ['https://art.bloat.cat', 'https://da.opnxng.com']],
  ['geeksForGeeks', 'GeeksForGeeks', ['geeksforgeeks.org', 'www.geeksforgeeks.org'], 'nerdsForNerds', 'NerdsForNerds', ['https://nerds.vern.cc']],
  ['coub', 'Coub', ['coub.com', 'www.coub.com'], 'koub', 'Koub', ['https://koub.vern.cc']],
  ['chefkoch', 'Chefkoch', ['chefkoch.de', 'www.chefkoch.de'], 'gocook', 'GoCook', ['https://gocook.vern.cc']]
]
for (const [id, name, hosts, frontendId, frontendName, instances] of STARTER_SERVICES) {
  SERVICE_CATALOG[id] = simpleService(name, hosts, frontendId, frontendName, instances)
}
SERVICE_CATALOG.tekstowo = {
  name: 'Tekstowo', confidence: 'starter',
  originalHosts: ['tekstowo.pl', 'www.tekstowo.pl'],
  defaultFrontend: 'tekstoLibre',
  frontends: { tekstoLibre: { name: 'TekstoLibre', instances: ['https://davilarek.github.io'] } },
  rules: [{ source: '^https?://(www\\.)?tekstowo\\.pl/?(.*)', path: '/TekstoLibre/$2' }]
}

// --- Proven policy reducers (verified by scripts/proofs/verify.mjs via gdp-wired) ---

function decideUrlRoute({ validUrl, matchesOriginal, excluded, bypassed, globalEnabled, serviceEnabled, templateMatched, knownFrontend, freedirectWouldSend }) {
  if (!validUrl) return { action: 'none', reason: 'invalid-url' }
  if (matchesOriginal) {
    if (excluded) return { action: 'allow', reason: 'excluded' }
    if (bypassed) return { action: 'allow', reason: 'bypassed' }
    if (!globalEnabled) return { action: 'none', reason: 'disabled' }
    if (serviceEnabled && templateMatched) return { action: 'redirect', reason: 'matched' }
    return { action: 'none', reason: 'no-match' }
  }
  if (knownFrontend) {
    return freedirectWouldSend
      ? { action: 'reverse-own', reason: 'frontend' }
      : { action: 'reverse-external', reason: 'external-redirect' }
  }
  return { action: 'none', reason: 'no-match' }
}

function isHealthyResponse({ opaque, statusOk, bodyError }) {
  return Boolean(opaque || (statusOk && !bodyError))
}

function shouldRestoreLiftedRules(liftedGeneration, currentGeneration) {
  return liftedGeneration === currentGeneration
}

// --- State & normalization ---

const RETIRED_DEFAULT_INSTANCES = {
  youtube: new Set(['https://yewtu.be', 'https://vid.puffyan.us', 'https://invidious.f5.si']),
  reddit: new Set(['https://redlib.net', 'https://libreddit.bus-hit.me']),
  twitter: new Set(['https://nitter.poast.org']),
  tiktok: new Set(['https://proxitok.pabloferreiro.es']),
  wikipedia: new Set(['https://wiki.froth.zone']),
  imdb: new Set(['https://libremdb.iket.me']),
  fandom: new Set(['https://antifandom.com']),
  stackOverflow: new Set(['https://ao.vern.cc'])
}

function defaultState() {
  const services = {}
  const balanced = new Set(PROFILES.balanced.enabledServices)
  for (const [id, service] of Object.entries(SERVICE_CATALOG)) {
    const frontend = service.defaultFrontend
    services[id] = {
      enabled: balanced.has(id),
      frontend,
      instance: service.frontends[frontend].instances[0],
      customInstances: [],
      favoriteInstances: [],
      health: {}
    }
  }
  return {
    schemaVersion: 1,
    globalEnabled: true,
    farsideBaseUrl: DEFAULT_FARSIDE_BASE_URL,
    farsideFallbackEnabled: true,
    profile: 'balanced',
    exclusions: [],
    services,
    diagnostics: {
      lastGeneratedAt: null,
      lastRuleCount: 0,
      bypassedUrls: [],
      lastError: null,
      lastHealthCheckAt: null,
      lastHealthError: null,
      lastInstanceRefreshAt: null,
      lastInstanceRefreshError: null,
      lastRejectedRules: []
    }
  }
}

function normalizeInstanceOrigin(value) {
  try {
    const url = new URL(String(value))
    return url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

const normalizeFarsideBaseUrl = value => normalizeInstanceOrigin(value) || DEFAULT_FARSIDE_BASE_URL
const farsideBaseUrl = state => normalizeFarsideBaseUrl(state?.farsideBaseUrl)
const farsideServiceForFrontend = frontendId => FARSIDE_FRONTEND_MAP[frontendId] || null

function farsidePathForFrontend(frontendId, path) {
  const service = farsideServiceForFrontend(frontendId)
  if (!service || typeof path !== 'string' || /^https?:/i.test(path) || path.startsWith('$')) return null
  return `/${service}${path.startsWith('/') ? path : `/${path}`}`
}

function normalizeConfiguredInstance(serviceId, frontendId, value) {
  const raw = String(value ?? '')
  const builtin = SERVICE_CATALOG[serviceId]?.frontends?.[frontendId]?.instances ?? []
  return builtin.includes(raw) ? raw : normalizeInstanceOrigin(raw)
}

function sanitizeStringArray(values, mapper = value => String(value), limit = 50) {
  if (!Array.isArray(values)) return []
  return Array.from(new Set(values.map(mapper).filter(Boolean))).slice(0, limit)
}

function sanitizeCustomFrontendId(value) {
  const id = String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return id ? `custom:${id}` : null
}

function sanitizeCustomFrontends(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [rawId, raw] of Object.entries(value)) {
    const id = sanitizeCustomFrontendId(rawId.replace(/^custom:/, ''))
    if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const instances = sanitizeStringArray(raw.instances, normalizeInstanceOrigin)
    if (!instances.length) continue
    result[id] = { name: String(raw.name || rawId.replace(/^custom:/, '')).trim().slice(0, 80) || 'Custom', instances }
  }
  return result
}

const serviceFrontends = (service, config = {}) => ({ ...service.frontends, ...sanitizeCustomFrontends(config.customFrontends) })

function sanitizeHealth(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [instance, health] of Object.entries(value)) {
    const origin = normalizeInstanceOrigin(instance)
    if (!origin || !health || typeof health !== 'object' || Array.isArray(health)) continue
    result[origin] = {
      ok: Boolean(health.ok),
      status: Number.isFinite(health.status) ? Number(health.status) : null,
      latencyMs: Number.isFinite(health.latencyMs) ? Math.max(0, Math.round(Number(health.latencyMs))) : null,
      checkedAt: typeof health.checkedAt === 'string' ? health.checkedAt : null,
      error: typeof health.error === 'string' ? health.error.slice(0, 500) : null
    }
  }
  return result
}

function normalizeExclusionPattern(value) {
  const trimmed = String(value ?? '').trim()
  if (!trimmed) return null
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed.replace(/^\/+/, '')}`
  try {
    const url = new URL(candidate)
    if (!/^https?:$/.test(url.protocol) || !url.hostname || !url.hostname.includes('.')) return null
    const host = url.hostname.toLowerCase()
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
    return `${host}${path}${url.search}`.slice(0, 300)
  } catch {
    return null
  }
}

function exclusionRegexesForPattern(pattern) {
  const normalized = normalizeExclusionPattern(pattern)
  if (!normalized) return []
  let url
  try { url = new URL(`https://${normalized}`) } catch { return [] }
  const hosts = url.hostname.startsWith('www.') ? [url.hostname] : [url.hostname, `www.${url.hostname}`]
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
  const search = url.search || ''
  return hosts.map(host => {
    const h = escapeRegex(host)
    if (!path && !search) return `^https?://${h}(/.*|\\?.*|#.*)?$`
    if (search) return `^https?://${h}${escapeRegex(path || '/')}${escapeRegex(search)}([&#].*)?$`
    return `^https?://${h}${escapeRegex(path)}(/.*|\\?.*|#.*)?$`
  })
}

function isExcludedUrl(value, state) {
  let href
  try { href = new URL(value).href } catch { return false }
  return (state?.exclusions ?? []).some(pattern => exclusionRegexesForPattern(pattern).some(regex => {
    try { return new RegExp(regex, 'i').test(href) } catch { return false }
  }))
}

function normalizeServiceConfig(serviceId, base, patch = null) {
  const service = SERVICE_CATALOG[serviceId]
  if (!service) throw new Error('Unknown service')
  const raw = patch ? { ...base, ...patch } : (base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {})
  if (!patch) {
    if (serviceId === 'instagram' && raw.frontend === 'proxigram' && (!raw.instance || raw.instance === 'https://proxigram.lunar.icu')) {
      raw.frontend = service.defaultFrontend
      raw.instance = service.frontends[service.defaultFrontend].instances[0]
    }
    if (RETIRED_DEFAULT_INSTANCES[serviceId]?.has(raw.instance)) {
      raw.instance = service.frontends[service.defaultFrontend].instances[0]
    }
  }
  const customFrontends = sanitizeCustomFrontends(raw.customFrontends)
  const frontends = serviceFrontends(service, { customFrontends })
  const fallbackFrontend = base?.frontend in frontends ? base.frontend : service.defaultFrontend
  const frontend = raw.frontend in frontends ? raw.frontend : fallbackFrontend
  const customInstances = sanitizeStringArray(raw.customInstances, normalizeInstanceOrigin)
  const favoriteInstances = sanitizeStringArray(raw.favoriteInstances, normalizeInstanceOrigin)
  const chosen = normalizeConfiguredInstance(serviceId, frontend, raw.instance) || normalizeInstanceOrigin(raw.instance)
  const fallbackInstance = patch ? (normalizeConfiguredInstance(serviceId, frontend, base?.instance) || normalizeInstanceOrigin(base?.instance)) : null
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : Boolean(base?.enabled),
    frontend,
    instance: chosen || fallbackInstance || frontends[frontend].instances[0],
    customInstances,
    customFrontends,
    favoriteInstances,
    health: sanitizeHealth(patch ? base?.health : raw.health)
  }
}

function migrateState(rawState) {
  const defaults = defaultState()
  const input = rawState && typeof rawState === 'object' && !Array.isArray(rawState) ? rawState : {}
  const state = {
    ...defaults,
    globalEnabled: typeof input.globalEnabled === 'boolean' ? input.globalEnabled : defaults.globalEnabled,
    farsideBaseUrl: normalizeFarsideBaseUrl(input.farsideBaseUrl ?? defaults.farsideBaseUrl),
    farsideFallbackEnabled: typeof input.farsideFallbackEnabled === 'boolean' ? input.farsideFallbackEnabled : defaults.farsideFallbackEnabled,
    exclusions: sanitizeStringArray(input.exclusions, normalizeExclusionPattern, 100),
    profile: input.profile in PROFILES ? input.profile : defaults.profile,
    services: {}
  }
  for (const [id, serviceDefault] of Object.entries(defaults.services)) {
    state.services[id] = normalizeServiceConfig(id, { ...serviceDefault, ...(input.services?.[id] ?? {}) })
  }
  const d = input.diagnostics && typeof input.diagnostics === 'object' && !Array.isArray(input.diagnostics) ? input.diagnostics : {}
  state.diagnostics = {
    ...defaults.diagnostics,
    lastGeneratedAt: typeof d.lastGeneratedAt === 'string' ? d.lastGeneratedAt : null,
    lastRuleCount: Number.isFinite(d.lastRuleCount) ? Math.max(0, Math.round(Number(d.lastRuleCount))) : 0,
    lastError: typeof d.lastError === 'string' ? d.lastError.slice(0, 500) : null,
    bypassedUrls: sanitizeStringArray(d.bypassedUrls, v => { try { return new URL(String(v)).href } catch { return null } }, 20),
    lastHealthCheckAt: typeof d.lastHealthCheckAt === 'string' ? d.lastHealthCheckAt : null,
    lastHealthError: typeof d.lastHealthError === 'string' ? d.lastHealthError.slice(0, 500) : null,
    lastInstanceRefreshAt: typeof d.lastInstanceRefreshAt === 'string' ? d.lastInstanceRefreshAt : null,
    lastInstanceRefreshError: typeof d.lastInstanceRefreshError === 'string' ? d.lastInstanceRefreshError.slice(0, 500) : null,
    lastRejectedRules: Array.isArray(d.lastRejectedRules)
      ? d.lastRejectedRules.slice(0, 20).map(r => ({ id: Number(r.id) || null, serviceId: String(r.serviceId || ''), serviceName: String(r.serviceName || ''), source: String(r.source || ''), reason: String(r.reason || '').slice(0, 200) })).filter(r => r.id)
      : []
  }
  return state
}

async function getState() {
  const stored = await storageGet(['freedirectState'])
  return migrateState(stored.freedirectState)
}

async function saveState(state) {
  await storageSet({ freedirectState: state })
  await markLocalDirty()
}

function withStateWrite(mutator) {
  const run = stateWriteQueue.catch(() => null).then(async () => {
    const state = await getState()
    const result = await mutator(state)
    await saveState(state)
    return result
  })
  stateWriteQueue = run.then(() => null, () => null)
  return run
}

// --- iCloud sync (state transitions proven by gdp-wired syncMachine) ---
function stableStringify(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function hashString(value) {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

const stateHash = state => hashString(stableStringify(state))
const payloadHash = payload => (payload && typeof payload === 'object' && payload.state && typeof payload.state === 'object') ? stateHash(migrateState(payload.state)) : null

function syncStep(st, op) {
  const s = { enabled: Boolean(st.enabled), dirty: Boolean(st.dirty), conflict: Boolean(st.conflict), cloudPresent: Boolean(st.cloudPresent) }
  switch (op) {
    case 'localEdit':
      return s.enabled ? { ...s, dirty: true, action: s.conflict ? 'none' : 'schedulePush' } : { ...s, action: 'none' }
    case 'disable':
      return { ...s, enabled: false, conflict: false, action: 'none' }
    case 'enableEmpty':
      return { ...s, enabled: true, conflict: false, cloudPresent: false, action: 'push' }
    case 'enableSame':
      return { ...s, enabled: true, dirty: false, conflict: false, cloudPresent: true, action: 'none' }
    case 'enableDiff':
      return { ...s, enabled: true, conflict: true, cloudPresent: true, action: 'none' }
    case 'pushOk':
      return s.enabled && !s.conflict ? { ...s, dirty: false, cloudPresent: true, action: 'none' } : { ...s, action: 'none' }
    case 'pushChanged':
      return s.enabled && !s.conflict ? { ...s, dirty: true, cloudPresent: true, action: 'schedulePush' } : { ...s, action: 'none' }
    case 'pushFail':
      return s.enabled && !s.conflict ? { ...s, dirty: true, action: 'schedulePush' } : { ...s, action: 'none' }
    case 'pullEmpty':
      return s.enabled && !s.conflict ? { ...s, cloudPresent: false, action: s.dirty ? 'push' : 'none' } : { ...s, action: 'none' }
    case 'pullSame':
      return s.enabled && !s.conflict ? { ...s, dirty: false, cloudPresent: true, action: 'none' } : { ...s, action: 'none' }
    case 'pullUnchanged':
      return s.enabled && !s.conflict ? { ...s, cloudPresent: true, action: s.dirty ? 'push' : 'none' } : { ...s, action: 'none' }
    case 'pullNew':
      if (!s.enabled || s.conflict) return { ...s, action: 'none' }
      return s.dirty
        ? { ...s, conflict: true, cloudPresent: true, action: 'none' }
        : { ...s, dirty: false, conflict: false, cloudPresent: true, action: 'importCloud' }
    case 'pullNewRaced':
      return s.enabled && !s.conflict ? { ...s, dirty: true, conflict: true, cloudPresent: true, action: 'none' } : { ...s, action: 'none' }
    case 'resolveLocalOk':
      return s.conflict ? { ...s, dirty: false, conflict: false, cloudPresent: true, action: 'none' } : { ...s, action: 'none' }
    case 'resolveLocalFail':
      return s.conflict ? { ...s, conflict: true, action: 'none' } : { ...s, action: 'none' }
    case 'resolveCloudOk':
      return s.conflict ? { ...s, dirty: false, conflict: false, cloudPresent: true, action: 'importCloud' } : { ...s, action: 'none' }
    case 'removeOk':
      return { ...s, dirty: false, conflict: false, cloudPresent: false, action: 'none' }
    case 'removeFail':
      return { ...s, action: 'none' }
    default:
      return { ...s, action: 'none' }
  }
}

async function currentStateSnapshot() {
  const state = await getState()
  return { state, hash: stateHash(state) }
}

const defaultSyncMeta = () => ({ syncEnabled: true, localDirtyAt: null, localHash: null, cloudUpdatedAt: null, cloudOrigin: null, cloudHash: null, lastSyncAt: null, lastSyncError: null, deviceId: '', pendingConflict: null })

async function getSyncMeta() {
  if (syncMetaCache) return syncMetaCache
  const stored = await storageGet(['freedirectSyncMeta'])
  const raw = stored.freedirectSyncMeta
  const meta = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...defaultSyncMeta(), ...raw } : defaultSyncMeta()
  if (!meta.deviceId) {
    meta.deviceId = globalThis.crypto?.randomUUID?.() || `d-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    await saveSyncMeta(meta)
  }
  syncMetaCache = meta
  return meta
}

async function saveSyncMeta(meta) {
  syncMetaCache = meta
  await storageSet({ freedirectSyncMeta: meta })
}

function scheduleSyncPush() {
  if (syncPushTimer) return
  syncPushTimer = setTimeout(() => {
    syncPushTimer = null
    syncPush().catch(() => {})
  }, SYNC_PUSH_DEBOUNCE_MS)
}

function withSyncOperation(operation) {
  const run = syncOperationQueue.catch(() => null).then(operation)
  syncOperationQueue = run.then(() => null, () => null)
  return run
}

const metaFlags = meta => ({ enabled: meta.syncEnabled, dirty: Boolean(meta.localDirtyAt), conflict: Boolean(meta.pendingConflict), cloudPresent: Boolean(meta.cloudUpdatedAt) })

async function markLocalDirty() {
  if (suppressLocalDirty) return
  const meta = await getSyncMeta()
  const next = syncStep(metaFlags(meta), 'localEdit')
  if (!next.dirty) return
  await saveSyncMeta({ ...meta, localDirtyAt: new Date().toISOString() })
  if (next.action === 'schedulePush') scheduleSyncPush()
}

async function importCloudStateAtomically(cloudState, expectedHash = null) {
  let blockedHash = null
  suppressLocalDirty = true
  try {
    await withStateWrite(async latest => {
      if (expectedHash !== null) {
        const latestMeta = await getSyncMeta()
        const latestHash = stateHash(latest)
        if (latestMeta.localDirtyAt || latestHash !== expectedHash) {
          blockedHash = latestHash
          return latest
        }
      }
      for (const key of Object.keys(latest)) delete latest[key]
      Object.assign(latest, cloudState)
    })
  } finally {
    suppressLocalDirty = false
  }
  if (!blockedHash) await rebuildRules()
  return blockedHash
}

async function syncPushUnlocked({ force = false } = {}) {
  const meta = await getSyncMeta()
  if (!meta.syncEnabled) return { ok: false, reason: 'disabled' }
  if (meta.pendingConflict) return { ok: false, reason: 'pending conflict' }
  if (!force && !meta.localDirtyAt) return { ok: true, reason: 'up-to-date' }
  const { state, hash } = await currentStateSnapshot()
  const updatedAt = meta.localDirtyAt || new Date().toISOString()
  const retryDirtyAt = meta.localDirtyAt || (force ? updatedAt : null)
  const envelope = { format: 'freedirect-state', schemaVersion: state.schemaVersion, updatedAt, originDevice: meta.deviceId, contentHash: hash, state }
  const res = await sendNativeMessage({ type: 'syncPut', payload: envelope, updatedAt })
  const latestMeta = await getSyncMeta()
  const latestSnapshot = await currentStateSnapshot()
  const changed = latestSnapshot.hash !== hash || Boolean(latestMeta.localDirtyAt && latestMeta.localDirtyAt !== updatedAt)
  const pendingDirtyAt = changed ? (latestMeta.localDirtyAt || new Date().toISOString()) : retryDirtyAt
  const now = new Date().toISOString()
  if (res?.available === false || !res?.ok || res.written === false) {
    const error = res?.available === false
      ? sanitizeSyncError(res?.reason || 'iCloud unavailable')
      : (!res?.ok ? sanitizeSyncError(res?.error || res?.reason || 'syncPut failed') : 'iCloud has not accepted the upload yet')
    const next = syncStep(metaFlags(latestMeta), 'pushFail')
    await saveSyncMeta({ ...latestMeta, localDirtyAt: next.dirty ? pendingDirtyAt : null, localHash: latestSnapshot.hash, lastSyncAt: now, lastSyncError: error })
    if (res?.available !== false && next.action === 'schedulePush') scheduleSyncPush()
    return { ok: false, reason: res?.available === false ? 'unavailable' : error }
  }
  const next = syncStep(metaFlags(latestMeta), changed ? 'pushChanged' : 'pushOk')
  await saveSyncMeta({
    ...latestMeta,
    localDirtyAt: next.dirty ? pendingDirtyAt : null,
    localHash: latestSnapshot.hash,
    cloudUpdatedAt: res.cloudUpdatedAt || updatedAt,
    cloudOrigin: meta.deviceId,
    cloudHash: hash,
    lastSyncAt: now,
    lastSyncError: null
  })
  if (next.action === 'schedulePush') scheduleSyncPush()
  return { ok: true, pending: changed, cloudUpdatedAt: res.cloudUpdatedAt || updatedAt }
}

const syncPush = options => withSyncOperation(() => syncPushUnlocked(options))

async function syncPullUnlocked({ manual = false } = {}) {
  const initialMeta = await getSyncMeta()
  if (!initialMeta.syncEnabled && !manual) return { ok: false, reason: 'disabled' }
  if (initialMeta.pendingConflict) return { ok: false, reason: 'pending conflict' }
  const res = await sendNativeMessage({ type: 'syncGet' })
  const meta = await getSyncMeta()
  if (!meta.syncEnabled && !manual) return { ok: false, reason: 'disabled' }
  const now = new Date().toISOString()
  if (!res?.ok || res.available === false) {
    const reason = res?.available === false ? 'unavailable' : 'syncGet failed'
    await saveSyncMeta({ ...meta, lastSyncAt: now, lastSyncError: res?.available === false ? 'iCloud unavailable' : sanitizeSyncError(res?.reason || res?.error || 'syncGet failed') })
    return { ok: false, reason }
  }
  const { hash: localHash } = await currentStateSnapshot()
  const cloudUpdatedAt = res.cloudUpdatedAt || null
  const cloudOrigin = res.cloudOrigin || null
  const payload = res.payload
  const cloudHash = payloadHash(payload)
  if (!cloudUpdatedAt || payload == null) {
    const next = syncStep(metaFlags(meta), 'pullEmpty')
    await saveSyncMeta({ ...meta, localHash, cloudUpdatedAt: null, cloudOrigin: null, cloudHash: null, ...(next.action === 'push' || manual ? {} : { lastSyncAt: now, lastSyncError: null }) })
    if (next.action === 'push' || manual) return await syncPushUnlocked({ force: true })
    return { ok: true, reason: 'empty-cloud' }
  }
  if (!payload || typeof payload !== 'object' || !payload.state) {
    await saveSyncMeta({ ...meta, localHash, cloudUpdatedAt, cloudOrigin, cloudHash, lastSyncAt: now, lastSyncError: 'invalid cloud payload' })
    return { ok: false, reason: 'invalid cloud payload' }
  }
  if (cloudHash && cloudHash === localHash) {
    syncStep(metaFlags(meta), 'pullSame')
    await saveSyncMeta({ ...meta, localDirtyAt: null, localHash, cloudUpdatedAt, cloudOrigin, cloudHash, lastSyncAt: now, lastSyncError: null })
    return { ok: true, reason: 'same-content' }
  }
  if (!manual && meta.cloudUpdatedAt === cloudUpdatedAt && (!cloudHash || meta.cloudHash === cloudHash)) {
    const next = syncStep(metaFlags(meta), 'pullUnchanged')
    if (next.action === 'push') return await syncPushUnlocked()
    await saveSyncMeta({ ...meta, localHash, cloudUpdatedAt, cloudOrigin, cloudHash, lastSyncAt: now, lastSyncError: null })
    return { ok: true, reason: 'unchanged' }
  }
  const decision = syncStep(metaFlags(meta), 'pullNew')
  if (decision.conflict) {
    await saveSyncMeta({ ...meta, localHash, cloudUpdatedAt, cloudOrigin, cloudHash, pendingConflict: { cloudUpdatedAt, cloudOrigin, cloudHash, localHash } })
    return { ok: true, pending: true, reason: 'pending-conflict' }
  }
  const cloudState = migrateState(payload.state)
  const racedHash = await importCloudStateAtomically(cloudState, localHash)
  if (racedHash) {
    syncStep(metaFlags(meta), 'pullNewRaced')
    const latestMeta = await getSyncMeta()
    await saveSyncMeta({ ...latestMeta, localHash: racedHash, cloudUpdatedAt, cloudOrigin, cloudHash, pendingConflict: { cloudUpdatedAt, cloudOrigin, cloudHash, localHash: racedHash } })
    return { ok: true, pending: true, reason: 'pending-conflict' }
  }
  const importedHash = stateHash(cloudState)
  const postMeta = await getSyncMeta()
  await saveSyncMeta({
    ...postMeta,
    localDirtyAt: postMeta.localDirtyAt || null,
    localHash: postMeta.localDirtyAt ? (await currentStateSnapshot()).hash : importedHash,
    cloudUpdatedAt, cloudOrigin, cloudHash: cloudHash || importedHash,
    lastSyncAt: now, lastSyncError: null
  })
  if (postMeta.localDirtyAt) scheduleSyncPush()
  return { ok: true, reason: 'imported' }
}

const syncPull = options => withSyncOperation(() => syncPullUnlocked(options))

async function getSyncStatus() {
  const [meta, status] = await Promise.all([getSyncMeta(), sendNativeMessage({ type: 'syncStatus' })])
  return { ...meta, available: Boolean(status?.available) }
}

async function setSyncEnabledUnlocked(enabled) {
  const meta = await getSyncMeta()
  if (!enabled) {
    syncStep(metaFlags(meta), 'disable')
    await saveSyncMeta({ ...meta, syncEnabled: false, pendingConflict: null })
    return { ok: true, syncEnabled: false }
  }
  const { hash: localHash } = await currentStateSnapshot()
  await saveSyncMeta({ ...meta, syncEnabled: true, localHash, pendingConflict: null, lastSyncError: null })
  const res = await sendNativeMessage({ type: 'syncGet' })
  const latestMeta = await getSyncMeta()
  const latestSnapshot = await currentStateSnapshot()
  if (!res?.ok || res.available === false) {
    const err = res?.available === false ? 'iCloud unavailable' : sanitizeSyncError(res?.reason || res?.error || 'syncGet failed')
    await saveSyncMeta({ ...latestMeta, syncEnabled: true, localHash: latestSnapshot.hash, pendingConflict: null, lastSyncError: err })
    return { ok: false, reason: res?.available === false ? 'unavailable' : 'syncGet failed' }
  }
  const cloudUpdatedAt = res.cloudUpdatedAt || null
  const cloudOrigin = res.cloudOrigin || null
  const cloudHash = payloadHash(res.payload)
  if (!cloudUpdatedAt || res.payload == null) {
    syncStep(metaFlags(latestMeta), 'enableEmpty')
    return await syncPushUnlocked({ force: true })
  }
  if (cloudHash && cloudHash === latestSnapshot.hash) {
    syncStep(metaFlags(latestMeta), 'enableSame')
    await saveSyncMeta({ ...latestMeta, syncEnabled: true, localDirtyAt: null, localHash: latestSnapshot.hash, cloudUpdatedAt, cloudOrigin, cloudHash, pendingConflict: null, lastSyncAt: new Date().toISOString(), lastSyncError: null })
    return { ok: true, reason: 'same-content' }
  }
  syncStep(metaFlags(latestMeta), 'enableDiff')
  await saveSyncMeta({
    ...latestMeta, syncEnabled: true, localHash: latestSnapshot.hash,
    cloudUpdatedAt, cloudOrigin, cloudHash,
    pendingConflict: { cloudUpdatedAt, cloudOrigin, cloudHash, localHash: latestSnapshot.hash },
    lastSyncError: null
  })
  return { ok: true, pending: true }
}

const setSyncEnabled = enabled => withSyncOperation(() => setSyncEnabledUnlocked(enabled))

async function syncResolveUnlocked(direction) {
  const meta = await getSyncMeta()
  if (!meta.pendingConflict) throw new Error('No pending sync conflict')
  if (direction !== 'local' && direction !== 'cloud') throw new Error(`Unknown direction: ${direction}`)
  if (direction === 'local') {
    await saveSyncMeta({ ...meta, pendingConflict: null })
    try {
      const result = await syncPushUnlocked({ force: true })
      if (result.ok) { syncStep(metaFlags(meta), 'resolveLocalOk'); return result }
      syncStep(metaFlags(meta), 'resolveLocalFail')
      const latestMeta = await getSyncMeta()
      await saveSyncMeta({ ...latestMeta, pendingConflict: meta.pendingConflict })
      return result
    } catch (error) {
      syncStep(metaFlags(meta), 'resolveLocalFail')
      const latestMeta = await getSyncMeta()
      await saveSyncMeta({ ...latestMeta, pendingConflict: meta.pendingConflict })
      throw error
    }
  }
  const res = await sendNativeMessage({ type: 'syncGet' })
  if (!res?.ok) throw new Error(res?.error || 'syncGet failed')
  const payload = res.payload
  if (!payload || typeof payload !== 'object' || !payload.state) throw new Error('invalid cloud payload')
  const cloudHash = payloadHash(payload)
  const imported = migrateState(payload.state)
  await importCloudStateAtomically(imported)
  syncStep(metaFlags(meta), 'resolveCloudOk')
  const importedHash = stateHash(imported)
  const latestMeta = await getSyncMeta()
  await saveSyncMeta({
    ...latestMeta, pendingConflict: null, localDirtyAt: null, localHash: importedHash,
    cloudUpdatedAt: res.cloudUpdatedAt || null, cloudOrigin: res.cloudOrigin || null,
    cloudHash: cloudHash || importedHash, lastSyncAt: new Date().toISOString(), lastSyncError: null
  })
  return { ok: true, reason: 'imported' }
}

const syncResolve = direction => withSyncOperation(() => syncResolveUnlocked(direction))

async function removeSyncCloudUnlocked() {
  const res = await sendNativeMessage({ type: 'syncRemove' })
  if (!res?.ok) {
    syncStep(metaFlags(await getSyncMeta()), 'removeFail')
    throw new Error(sanitizeSyncError(res?.error || res?.reason || 'syncRemove failed'))
  }
  if (res.removed === false) throw new Error('iCloud has not accepted the removal yet')
  const meta = await getSyncMeta()
  syncStep(metaFlags(meta), 'removeOk')
  await saveSyncMeta({ ...meta, cloudUpdatedAt: null, cloudOrigin: null, cloudHash: null, localDirtyAt: null, pendingConflict: null, lastSyncAt: new Date().toISOString(), lastSyncError: null })
  return { ok: true, removed: true, available: Boolean(res?.available) }
}

const removeSyncCloud = () => withSyncOperation(removeSyncCloudUnlocked)

// --- Public instances & DNR rules ---
function mergePublicInstanceData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0
  let added = 0
  for (const service of Object.values(SERVICE_CATALOG)) {
    for (const [frontendId, frontend] of Object.entries(service.frontends)) {
      const publicInstances = sanitizeStringArray(data[frontendId]?.clearnet, normalizeInstanceOrigin)
      if (!publicInstances.length) continue
      const before = frontend.instances.length
      frontend.instances = publicInstances
      added += Math.max(0, frontend.instances.length - before)
    }
  }
  return added
}

async function loadBundledPublicInstances() {
  if (bundledInstancesLoaded) return { ok: true, bundled: true }
  const url = api.runtime?.getURL ? api.runtime.getURL(INSTANCE_SNAPSHOT_PATH) : INSTANCE_SNAPSHOT_PATH
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error(`Bundled instance snapshot failed: HTTP ${response.status}`)
  const added = mergePublicInstanceData(await response.json())
  bundledInstancesLoaded = true
  return { ok: true, bundled: true, added }
}

async function loadPublicInstances({ force = false, bundledOnly = false } = {}) {
  try { await loadBundledPublicInstances() } catch {}
  const { freedirectPublicInstances: cached } = await storageGet(['freedirectPublicInstances'])
  if (cached?.data) mergePublicInstanceData(cached.data)
  if (bundledOnly) return { ok: true, bundled: true, cached: Boolean(cached?.data), fetchedAt: cached?.fetchedAt ?? null }
  if (!force && cached?.data && Date.now() - Date.parse(cached.fetchedAt || 0) < INSTANCE_CACHE_MAX_AGE_MS) {
    return { ok: true, cached: true, fetchedAt: cached.fetchedAt }
  }
  let lastError = null
  for (const url of INSTANCE_SOURCES) {
    try {
      const result = await fetchWithTimeout(url, HEALTH_TIMEOUT_MS)
      if (!result.response?.ok) throw new Error(`HTTP ${result.response?.status || 'failed'}`)
      const data = await result.response.json()
      const fetchedAt = new Date().toISOString()
      mergePublicInstanceData(data)
      await storageSet({ freedirectPublicInstances: { fetchedAt, source: url, data } })
      await withStateWrite(state => {
        state.diagnostics.lastInstanceRefreshAt = fetchedAt
        state.diagnostics.lastInstanceRefreshError = null
      })
      return { ok: true, cached: false, fetchedAt, source: url }
    } catch (error) {
      lastError = error
    }
  }
  if (cached?.data) return { ok: true, cached: true, fetchedAt: cached.fetchedAt, warning: String(lastError?.message ?? lastError) }
  const reason = String(lastError?.message ?? lastError ?? 'No public instance source available')
  await withStateWrite(state => { state.diagnostics.lastInstanceRefreshError = reason })
  return { ok: false, reason }
}

function selectedInstance(serviceId, state) {
  const service = SERVICE_CATALOG[serviceId]
  const config = state.services[serviceId]
  const frontends = serviceFrontends(service, config)
  const frontendId = config.frontend in frontends ? config.frontend : service.defaultFrontend
  const frontend = frontends[frontendId]
  const chosen = normalizeConfiguredInstance(serviceId, frontendId, config.instance)
  if (chosen) return chosen
  return [...(config.favoriteInstances ?? []), ...(config.customInstances ?? []), ...frontend.instances][0]
}

function templateSubstitution(instance, path, { dnr = false } = {}) {
  const base = instance.endsWith('://') ? instance : instance.replace(/\/$/, '')
  return base + (dnr ? path.replaceAll('$', '\\') : path)
}

function ruleRecords(state) {
  if (!state.globalEnabled) return []
  const records = []
  let id = RULE_ID_BASE
  for (const pattern of state.exclusions ?? []) {
    for (const regexFilter of exclusionRegexesForPattern(pattern)) {
      if (records.length >= MAX_RULES) break
      const rule = { id: id++, priority: 50, action: { type: 'allow' }, condition: { regexFilter, resourceTypes: ['main_frame'] } }
      records.push({ id: rule.id, serviceId: 'exclusion', serviceName: 'Exclusion', frontendId: 'allow', frontendName: 'Allow original', instance: pattern, source: regexFilter, substitution: '(excluded)', rule })
    }
  }
  for (const [serviceId, service] of Object.entries(SERVICE_CATALOG)) {
    const config = state.services[serviceId]
    if (!config?.enabled) continue
    const frontends = serviceFrontends(service, config)
    const frontendId = config.frontend in frontends ? config.frontend : service.defaultFrontend
    const frontend = frontends[frontendId]
    if (frontend.appProtocol) continue
    const instance = selectedInstance(serviceId, state)
    const dnrTemplates = (frontend.rules ?? service.rules).flatMap(t =>
      Array.isArray(t.dnrRules) && t.dnrRules.length
        ? t.dnrRules.map(r => ({ ...t, ...r, priority: r.priority ?? t.priority }))
        : [t]
    )
    for (const template of dnrTemplates) {
      if (records.length >= MAX_RULES || !template.path) break
      const substitution = templateSubstitution(instance, template.path, { dnr: true })
      const rule = {
        id: id++,
        priority: template.priority ?? 10,
        action: { type: 'redirect', redirect: { regexSubstitution: substitution } },
        condition: { regexFilter: template.source, resourceTypes: ['main_frame'] }
      }
      records.push({ id: rule.id, serviceId, serviceName: service.name, frontendId, frontendName: frontend.name, instance, source: template.source, substitution, rule })
    }
  }
  return records
}

const makeRules = state => ruleRecords(state).map(r => r.rule)
const rulePreview = state => ruleRecords(state).map(({ rule, ...meta }) => meta)

async function supportedDnrRules(rules) {
  if (!api.declarativeNetRequest?.isRegexSupported) return { rules, rejected: [] }
  const accepted = []
  const rejected = []
  for (const rule of rules) {
    try {
      const res = await callApi(api.declarativeNetRequest, 'isRegexSupported', { regex: rule.condition.regexFilter })
      if (res?.isSupported === false) rejected.push({ id: rule.id, reason: res.reason || 'unsupported regex' })
      else accepted.push(rule)
    } catch {
      accepted.push(rule)
    }
  }
  return { rules: accepted, rejected }
}

function rebuildRules() {
  const run = ruleRebuildQueue.catch(() => null).then(rebuildRulesNow)
  ruleRebuildQueue = run.then(() => null, () => null)
  return run
}

async function removeDynamicRulesInChunks(ruleIds) {
  const unique = Array.from(new Set(ruleIds.filter(Number.isFinite)))
  if (!unique.length || !api.declarativeNetRequest?.updateDynamicRules) return
  for (let offset = 0; offset < unique.length; offset += DNR_REMOVE_CHUNK_SIZE) {
    const chunk = unique.slice(offset, offset + DNR_REMOVE_CHUNK_SIZE)
    try {
      await callApi(api.declarativeNetRequest, 'updateDynamicRules', { removeRuleIds: chunk, addRules: [] })
    } catch {
      for (const id of chunk) {
        try { await callApi(api.declarativeNetRequest, 'updateDynamicRules', { removeRuleIds: [id], addRules: [] }) } catch {}
      }
    }
  }
}

async function rebuildRulesNow() {
  ruleRebuildGeneration += 1
  const state = await getState()
  const existing = await callApi(api.declarativeNetRequest, 'getDynamicRules')
  const removeRuleIds = existing.map(rule => rule.id)
  const records = ruleRecords(state)
  const validation = await supportedDnrRules(records.map(r => r.rule))
  const addRules = validation.rules
  const metadataById = new Map(records.map(r => [r.rule.id, r]))
  const rejectedRules = validation.rejected.map(r => ({ id: r.id, reason: r.reason || 'unsupported regex' }))
  const diagnostics = { lastGeneratedAt: new Date().toISOString(), lastRuleCount: 0, lastRejectedRules: [], lastError: null }

  // Install/replace each rule atomically first so Safari never sees a no-rule
  // window, retry transient appex-reload parse failures, then sweep stale IDs.
  const installedIds = new Set()
  let pending = addRules.map(rule => ({ rule, error: null }))
  for (const delay of [0, 800, 2000]) {
    if (!pending.length) break
    if (delay) await new Promise(r => setTimeout(r, delay))
    const failed = []
    for (const item of pending) {
      try {
        await callApi(api.declarativeNetRequest, 'updateDynamicRules', { removeRuleIds: [item.rule.id], addRules: [item.rule] })
        installedIds.add(item.rule.id)
      } catch (error) {
        failed.push({ rule: item.rule, error: String(error?.message ?? error) })
      }
    }
    pending = failed
  }
  diagnostics.lastRuleCount = installedIds.size
  for (const item of pending) rejectedRules.push({ id: item.rule.id, reason: item.error })

  if (pending.length) {
    try { await callApi(api.declarativeNetRequest, 'updateDynamicRules', { removeRuleIds: pending.map(p => p.rule.id), addRules: [] }) }
    catch (error) { diagnostics.lastError = String(error?.message ?? error) }
  }

  const clearIds = new Set(removeRuleIds.filter(id => !installedIds.has(id)))
  for (let id = RULE_ID_BASE; id < RULE_ID_BASE + MAX_RULES; id++) if (!installedIds.has(id)) clearIds.add(id)
  try { await removeDynamicRulesInChunks(Array.from(clearIds)) }
  catch (error) { if (!diagnostics.lastError) diagnostics.lastError = String(error?.message ?? error) }

  if (!addRules.length) {
    const leftover = (await callApi(api.declarativeNetRequest, 'getDynamicRules')).map(r => r.id).filter(id => !installedIds.has(id))
    if (leftover.length) {
      try { await removeDynamicRulesInChunks(leftover) }
      catch (error) { if (!diagnostics.lastError) diagnostics.lastError = String(error?.message ?? error) }
    }
  }

  diagnostics.lastRejectedRules = rejectedRules.map(r => ({
    id: r.id,
    serviceId: metadataById.get(r.id)?.serviceId || null,
    serviceName: metadataById.get(r.id)?.serviceName || null,
    source: metadataById.get(r.id)?.source || null,
    reason: r.reason || 'unsupported regex'
  }))
  if (!diagnostics.lastError && diagnostics.lastRejectedRules.length) {
    diagnostics.lastError = `${diagnostics.lastRejectedRules.length} dynamic redirect rules were skipped.`
  }
  return await withStateWrite(latest => {
    latest.diagnostics = { ...latest.diagnostics, ...diagnostics }
    return latest.diagnostics
  })
}

// --- URL matching, reverse & Farside ---
function hostMatchesService(host, serviceId, service) {
  let bestScore = -1
  for (const candidate of service.originalHosts) {
    const normalized = candidate.replace(/^www\./, '')
    let score = -1
    if (host === normalized) score = 10000 + normalized.length
    else if (host.endsWith('.' + normalized)) score = normalized.length
    if (score > bestScore) bestScore = score
  }
  if (bestScore < 0 && (serviceId === 'search' || serviceId === 'maps')) {
    if (serviceId === 'maps' && /^maps\.google\.[^./]+(\.[^./]+)?$/.test(host)) bestScore = 10020
    else if (/^google\.[^./]+(\.[^./]+)?$/.test(host)) bestScore = 10010
  }
  return bestScore
}

function servicesForOriginal(url) {
  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  const matches = []
  for (const [id, service] of Object.entries(SERVICE_CATALOG)) {
    const score = hostMatchesService(host, id, service)
    if (score >= 0) matches.push({ id, service, score })
  }
  matches.sort((a, b) => b.score - a.score)
  return matches.map(({ id, service }) => [id, service])
}

function serviceForOriginal(url) {
  const matches = servicesForOriginal(url)
  if (matches.length <= 1) return matches[0] ?? null
  for (const [id, service] of matches) {
    const templates = service.frontends?.[service.defaultFrontend]?.rules ?? service.rules
    if (templates.some(t => new RegExp(t.source).test(url.href))) return [id, service]
  }
  return matches[0]
}

const applyTemplateRedirect = (urlString, state) => diagnoseUrl(urlString, state).redirectUrl

function redirectForServiceUrl(serviceId, service, config, url, state, { forceFarside = false } = {}) {
  if (!config?.enabled) return null
  const frontends = serviceFrontends(service, config)
  const frontendId = config.frontend in frontends ? config.frontend : service.defaultFrontend
  const frontend = frontends[frontendId]
  const rawInstance = forceFarside ? farsideBaseUrl(state) : selectedInstance(serviceId, state)
  const instance = frontend.appProtocol ? rawInstance : rawInstance.replace(/\/$/, '')
  for (const template of frontend.rules ?? service.rules) {
    const regex = new RegExp(template.source)
    if (!regex.test(url.href)) continue
    const path = forceFarside ? farsidePathForFrontend(frontendId, template.path) : template.path
    if (!path) return null
    return {
      url: url.href,
      serviceId,
      serviceName: service.name,
      frontendName: `${frontend.name}${forceFarside ? ' via Farside' : ''}`,
      instance,
      redirectUrl: url.href.replace(regex, templateSubstitution(instance, path)),
      reason: 'matched'
    }
  }
  return null
}

function diagnoseUrl(urlString, state) {
  let url
  try { url = new URL(urlString) } catch {
    return { url: null, serviceId: null, serviceName: null, frontendName: null, instance: null, redirectUrl: null, reverseUrl: null, reason: 'invalid-url' }
  }
  const frontend = lookupKnownFrontend(urlString, state)
  const reversed = frontend?.originalUrl ?? null
  const originalMatches = servicesForOriginal(url)
  const matchesOriginal = originalMatches.length > 0
  const [primaryId, primaryService] = matchesOriginal ? (serviceForOriginal(url) || originalMatches[0]) : [null, null]
  const excluded = matchesOriginal && isExcludedUrl(url.href, state)
  const bypassed = matchesOriginal && isBypassedUrl(url.href, state)

  let matchedResult = null
  if (matchesOriginal && !excluded && !bypassed && state.globalEnabled) {
    for (const [serviceId, service] of originalMatches) {
      const result = redirectForServiceUrl(serviceId, service, state.services[serviceId], url, state)
      if (result) { matchedResult = result; break }
    }
  }

  const freedirectMatch = !matchesOriginal && frontend?.originalUrl ? freedirectWouldSendToFrontend(frontend.originalUrl, url.href, state) : null
  const route = decideUrlRoute({
    validUrl: true,
    matchesOriginal,
    excluded,
    bypassed,
    globalEnabled: Boolean(state.globalEnabled),
    serviceEnabled: Boolean(matchedResult),
    templateMatched: Boolean(matchedResult),
    knownFrontend: Boolean(frontend?.originalUrl),
    freedirectWouldSend: Boolean(freedirectMatch)
  })

  if (route.action === 'redirect' && matchedResult) return { ...matchedResult, reverseUrl: reversed }
  if (matchesOriginal) {
    return { url: url.href, serviceId: primaryId, serviceName: primaryService.name, frontendName: null, instance: null, redirectUrl: null, reverseUrl: reversed, reason: route.reason }
  }
  if (route.action === 'reverse-own' && freedirectMatch) {
    return { url: url.href, serviceId: freedirectMatch.serviceId, serviceName: freedirectMatch.serviceName, frontendName: freedirectMatch.frontendName, instance: freedirectMatch.instance, redirectUrl: null, reverseUrl: reversed, reason: route.reason }
  }
  if (route.action === 'reverse-external' && frontend) {
    return { url: url.href, serviceId: frontend.serviceId, serviceName: frontend.serviceName, frontendName: frontend.frontendName, instance: null, redirectUrl: null, reverseUrl: reversed, reason: route.reason }
  }
  return { url: url.href, serviceId: null, serviceName: null, frontendName: null, instance: null, redirectUrl: null, reverseUrl: null, reason: route.reason }
}

function originalUrlForServicePath(serviceId, pathname, search, hash) {
  const service = SERVICE_CATALOG[serviceId]
  if (!service) return null
  if (serviceId === 'youtube' && pathname.startsWith('/watch')) {
    const cleaned = new URL(`https://www.youtube.com${pathname}${search || ''}`)
    cleaned.searchParams.delete('local')
    return cleaned.href
  }
  if (serviceId === 'youtube' && pathname.startsWith('/embed/')) return `https://www.youtube.com${pathname}${search}`
  if (serviceId === 'wikipedia' && pathname.startsWith('/wiki/')) return `https://en.wikipedia.org${pathname}${search}${hash}`
  if (serviceId === 'fandom') {
    const match = pathname.match(/^\/([^/]+)\/wiki\/(.*)$/)
    if (match) return `https://${match[1]}.fandom.com/wiki/${match[2]}${search}${hash}`
  }
  if (serviceId === 'search' && pathname.startsWith('/search')) return `https://www.google.com${pathname}${search}${hash}`
  if (serviceId === 'maps' && pathname.startsWith('/search')) return `https://maps.google.com${pathname}${search}${hash}`
  return `https://${service.originalHosts[0]}${pathname}${search}${hash}`
}

function lookupKnownFrontend(urlString, state) {
  let url
  try { url = new URL(urlString) } catch { return null }
  if ([farsideBaseUrl(state), DEFAULT_FARSIDE_BASE_URL, 'https://cf.farside.link'].includes(url.origin)) {
    const parts = url.pathname.split('/').filter(Boolean)
    const frontendId = parts.length ? FARSIDE_SERVICE_IDS[parts[0].toLowerCase()] : null
    if (frontendId) {
      for (const [serviceId, service] of Object.entries(SERVICE_CATALOG)) {
        if (serviceFrontends(service, state.services[serviceId])[frontendId]) {
          return { serviceId, serviceName: service.name, frontendId: null, frontendName: 'Farside', originalUrl: originalUrlForServicePath(serviceId, `/${parts.slice(1).join('/')}`, url.search, url.hash) }
        }
      }
    }
  }
  for (const [serviceId, service] of Object.entries(SERVICE_CATALOG)) {
    const config = state.services[serviceId]
    if (!config) continue
    for (const [frontendId, frontend] of Object.entries(serviceFrontends(service, config))) {
      for (const instance of [...(config.favoriteInstances ?? []), ...(config.customInstances ?? []), ...frontend.instances]) {
        try { if (url.hostname !== new URL(instance).hostname) continue } catch { continue }
        return { serviceId, serviceName: service.name, frontendId, frontendName: frontend.name, originalUrl: originalUrlForServicePath(serviceId, url.pathname, url.search, url.hash) }
      }
    }
  }
  return null
}

const reverseUrl = (urlString, state) => lookupKnownFrontend(urlString, state)?.originalUrl ?? null

function freedirectWouldSendToFrontend(originalUrlString, currentUrlString, state) {
  let originalUrl
  try { originalUrl = new URL(originalUrlString) } catch { return null }
  if (isExcludedUrl(originalUrl.href, state) || isBypassedUrl(originalUrl.href, state) || !state.globalEnabled) return null
  for (const [serviceId, service] of servicesForOriginal(originalUrl)) {
    const config = state.services[serviceId]
    if (!config?.enabled) continue
    const result = redirectForServiceUrl(serviceId, service, config, originalUrl, state)
    try {
      if (result?.redirectUrl && new URL(currentUrlString).hostname === new URL(result.redirectUrl).hostname) return result
    } catch {}
  }
  return null
}

function farsideForKnownHost(url, state, { selectedOnly = false } = {}) {
  if (url.origin === farsideBaseUrl(state)) return null
  for (const [serviceId, service] of Object.entries(SERVICE_CATALOG)) {
    const config = state.services[serviceId]
    if (!config?.enabled) continue
    const frontends = serviceFrontends(service, config)
    const entries = selectedOnly
      ? [[config.frontend in frontends ? config.frontend : service.defaultFrontend, null]]
      : Object.entries(frontends)
    for (const [frontendId, frontend] of entries) {
      if (!farsideServiceForFrontend(frontendId)) continue
      const candidates = selectedOnly
        ? [selectedInstance(serviceId, state)]
        : [...(config.favoriteInstances ?? []), ...(config.customInstances ?? []), ...(frontend?.instances ?? [])]
      for (const instance of candidates) {
        try { if (url.hostname !== new URL(instance).hostname) continue } catch { continue }
        const path = farsidePathForFrontend(frontendId, `${url.pathname}${url.search}${url.hash}`)
        if (path) return `${farsideBaseUrl(state)}${path}`
      }
    }
  }
  return null
}

function farsideFallbackRedirect(urlString, state, { respectGlobal = true } = {}) {
  if (!state?.farsideFallbackEnabled || (respectGlobal && !state?.globalEnabled)) return null
  let url
  try { url = new URL(urlString) } catch { return null }
  return farsideForKnownHost(url, state, { selectedOnly: true })
}

function farsideRedirectForUrl(urlString, state, { respectGlobal = false } = {}) {
  let url
  try { url = new URL(urlString) } catch { return null }
  const hit = farsideFallbackRedirect(url.href, state, { respectGlobal }) || farsideForKnownHost(url, state)
  if (hit) return hit
  for (const [serviceId, service] of Object.entries(SERVICE_CATALOG)) {
    const result = redirectForServiceUrl(serviceId, service, state.services[serviceId], url, state, { forceFarside: true })
    if (result?.redirectUrl && result.redirectUrl !== url.href) return result.redirectUrl
  }
  return null
}

function clearFarsideFallbackTimer(tabId) {
  const timer = pendingFarsideFallbacks.get(tabId)
  if (timer) clearTimeout(timer)
  pendingFarsideFallbacks.delete(tabId)
}

function scheduleFarsideFallbackTimer(tabId, url, state, delay = FARSIDE_LOAD_FALLBACK_MS) {
  if (!api.webNavigation?.onCompleted || tabId === undefined || tabId < 0) return
  if (!farsideFallbackRedirect(url, state)) return
  clearFarsideFallbackTimer(tabId)
  pendingFarsideFallbacks.set(tabId, setTimeout(async () => {
    pendingFarsideFallbacks.delete(tabId)
    try {
      if (api.tabs?.get && (await callApi(api.tabs, 'get', tabId))?.url !== url) return
      const target = farsideFallbackRedirect(url, await getState())
      if (target) await apiTabsUpdate(tabId, { url: target })
    } catch {}
  }, delay))
}

function applyProfile(state, profileId) {
  if (!(profileId in PROFILES)) throw new Error('Unknown profile')
  state.profile = profileId
  const enabledServices = PROFILES[profileId].enabledServices
  if (enabledServices === 'all') {
    for (const id of Object.keys(state.services)) state.services[id].enabled = true
  } else if (Array.isArray(enabledServices)) {
    for (const id of Object.keys(state.services)) state.services[id].enabled = enabledServices.includes(id)
  }
  return state
}

// --- Instance health checks ---
function looksLikeUnhealthyInstanceBody(rawText) {
  const sample = String(rawText || '').slice(0, 4096)
  if (!sample.trim()) return null
  const title = (sample.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (title && (/\b(404|410|429|500|502|503|504|52[0-6]|530)\b/.test(title) || /\b(not found|resource not found|bad gateway|service unavailable|gateway timeout|too many requests|rate limit(?:ed| exceeded)?|origin error|access denied)\b/.test(title))) {
    return title.slice(0, 120)
  }
  const plain = sample.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  if (plain.length < 1200 && /\b(404 not found|resource not found|page not found|cannot get \/|bad gateway|service unavailable|gateway timeout|too many requests|rate limit(?:ed| exceeded)?|instance (?:is )?(?:down|unavailable|offline)|sign in to x|log in to continue)\b/.test(plain)) {
    return 'Error or unavailable page detected'
  }
  return null
}

async function fetchWithTimeout(url, timeout = HEALTH_TIMEOUT_MS, { checkBody = false } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  const started = performance.now()
  try {
    const response = await fetch(url, { method: 'GET', cache: 'no-store', signal: controller.signal })
    const latencyMs = Math.round(performance.now() - started)
    const opaque = response.type === 'opaque'
    let bodyProblem = null
    if (checkBody && !opaque && response.ok && typeof response.text === 'function') {
      try { bodyProblem = looksLikeUnhealthyInstanceBody(await response.text()) } catch {}
    }
    const ok = isHealthyResponse({ opaque, statusOk: Boolean(response.ok), bodyError: Boolean(bodyProblem) })
    const error = ok ? null : (bodyProblem || (response.status ? `HTTP ${response.status}` : 'Unreachable'))
    return { ok, status: response.status || null, latencyMs, response, error }
  } finally {
    clearTimeout(timer)
  }
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length)
  let index = 0
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (index < items.length) {
      const current = index++
      results[current] = await worker(items[current], current)
    }
  }))
  return results
}

async function probeInstance(instance, timeout = HEALTH_TIMEOUT_MS) {
  const checkedAt = new Date().toISOString()
  try {
    const res = await fetchWithTimeout(instance, timeout, { checkBody: true })
    return { ok: res.ok, status: res.status, latencyMs: res.latencyMs, checkedAt, error: res.error ?? null }
  } catch (error) {
    return { ok: false, status: null, latencyMs: null, checkedAt, error: String(error?.message ?? error) }
  }
}

async function checkInstanceHealth(serviceId, instance) {
  const service = SERVICE_CATALOG[serviceId]
  if (!service) throw new Error('Unknown service')
  const state = await getState()
  const frontends = serviceFrontends(service, state.services[serviceId])
  const appFrontend = Object.values(frontends).find(f => f.appProtocol && f.instances.includes(instance))
  if (appFrontend) return { ok: true, status: null, latencyMs: null, checkedAt: new Date().toISOString(), error: null }
  const origin = normalizeInstanceOrigin(instance)
  if (!origin) throw new Error('Instance must be an HTTPS URL')
  const health = await probeInstance(origin)
  await withStateWrite(latest => {
    if (!latest.services[serviceId]) return
    latest.services[serviceId].health = { ...(latest.services[serviceId].health ?? {}), [origin]: health }
    latest.diagnostics.lastHealthCheckAt = health.checkedAt
    latest.diagnostics.lastHealthError = health.ok ? null : health.error
  })
  return health
}

async function selectBestInstance(serviceId) {
  await loadPublicInstances()
  const state = await getState()
  const service = SERVICE_CATALOG[serviceId]
  const config = state.services[serviceId]
  if (!service || !config) throw new Error('Unknown service')
  const frontends = serviceFrontends(service, config)
  const frontend = frontends[config.frontend in frontends ? config.frontend : service.defaultFrontend]
  const candidates = Array.from(new Set([...(config.favoriteInstances ?? []), ...(config.customInstances ?? []), ...frontend.instances])).slice(0, 80)
  if (!candidates.length) throw new Error('No instances available')
  if (frontend.appProtocol) {
    const health = { ok: true, status: null, latencyMs: null, checkedAt: new Date().toISOString(), error: null }
    await withStateWrite(latest => {
      if (latest.services[serviceId]) latest.services[serviceId] = normalizeServiceConfig(serviceId, latest.services[serviceId], { instance: candidates[0] })
    })
    await rebuildRules()
    return { serviceId, instance: candidates[0], health, checked: 1 }
  }
  const checked = await mapConcurrent(candidates, BEST_INSTANCE_CONCURRENCY, async instance => ({
    instance,
    health: await probeInstance(instance, BEST_INSTANCE_HEALTH_TIMEOUT_MS)
  }))
  const healthMap = { ...(config.health ?? {}) }
  let best = null
  for (const record of checked) {
    healthMap[record.instance] = record.health
    if (record.health.ok && (!best || record.health.latencyMs < best.health.latencyMs)) best = record
  }
  if (!best) throw new Error('No reachable instance found')
  await withStateWrite(latest => {
    if (!latest.services[serviceId]) return
    latest.services[serviceId] = normalizeServiceConfig(serviceId, latest.services[serviceId], { instance: best.instance })
    latest.services[serviceId].health = { ...(latest.services[serviceId].health ?? {}), ...healthMap }
    latest.diagnostics.lastHealthCheckAt = best.health.checkedAt
    latest.diagnostics.lastHealthError = null
  })
  await rebuildRules()
  return { serviceId, instance: best.instance, health: best.health, checked: candidates.length }
}

// --- Native messaging ---
function isTransientNativeError(reason) {
  const s = String(reason || '').toLowerCase()
  return s.includes('other version in use')
    || s.includes('invalid call to runtime.sendnativemessage')
    || s.includes('native messaging timed out')
    || s.includes("the operation couldn't be completed")
    || s.includes('connecting to the app failed')
}

function sanitizeSyncError(reason) {
  if (!reason) return reason
  const s = String(reason)
  if (isTransientNativeError(s)) return 'Safari is reloading the extension; try again in a moment'
  return s.replace(/<[^>]*>/g, '').trim().slice(0, 160) || s
}

function sendNativeMessageOnce(message) {
  if (!api.runtime.sendNativeMessage) return Promise.resolve({ ok: false, reason: 'native messaging unavailable' })
  return new Promise(resolve => {
    let settled = false
    const finish = response => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(response ?? { ok: false, reason: lastRuntimeError() ?? 'empty native response' })
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'native messaging timed out' }), HEALTH_TIMEOUT_MS)
    try {
      const result = api.runtime.sendNativeMessage(NATIVE_APP_ID, message, finish)
      if (result?.then) result.then(finish, err => finish({ ok: false, reason: String(err?.message ?? err) }))
    } catch {
      try {
        const result = api.runtime.sendNativeMessage(message, finish)
        if (result?.then) result.then(finish, err => finish({ ok: false, reason: String(err?.message ?? err) }))
      } catch (err) {
        finish({ ok: false, reason: String(err?.message ?? err) })
      }
    }
  })
}

async function sendNativeMessage(message) {
  let last
  for (const delay of [0, 500, 1500]) {
    if (delay) await new Promise(r => setTimeout(r, delay))
    last = await sendNativeMessageOnce(message)
    if (last?.ok || !isTransientNativeError(last?.reason)) return last
  }
  return last
}

// --- Tabs, navigation, bypasses & menus ---
async function activeTab() {
  return (await callApi(api.tabs, 'query', { active: true, currentWindow: true }))?.[0]
}

async function updateActionIconForTab(tab) {
  const actionApi = api.action ?? api.browserAction
  if (!actionApi?.setIcon) return
  try {
    const state = await getState()
    const diagnosis = tab?.url ? diagnoseUrl(tab.url, state) : null
    const active = Boolean(state.globalEnabled && (diagnosis?.redirectUrl || diagnosis?.reason === 'frontend'))
    const details = { path: active ? TOOLBAR_ICONS.active : TOOLBAR_ICONS.inactive }
    if (tab?.id !== undefined) details.tabId = tab.id
    await callApi(actionApi, 'setIcon', details)
  } catch {}
}

const updateCurrentActionIcon = async () => { try { await updateActionIconForTab(await activeTab()) } catch {} }

function safeHttpUrl(value) {
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

const isAppProtocolRedirect = url => /^(freetube|materialious|yattee):\/\//i.test(String(url || ''))

async function openRedirectInTab(tabId, redirected, previousUrl = null) {
  await apiTabsUpdate(tabId, { url: redirected })
  if (!isAppProtocolRedirect(redirected)) return
  setTimeout(async () => {
    const restoreUrl = safeHttpUrl(previousUrl)
    if (restoreUrl) { try { await apiTabsUpdate(tabId, { url: restoreUrl }); return } catch {} }
    try { if (api.tabs?.remove) await callApi(api.tabs, 'remove', tabId) } catch {}
  }, 900)
}

async function redirectNavigationUrl(tabId, url, { rescue = false } = {}) {
  if (tabId === undefined || tabId < 0 || !/^https?:/.test(url || '')) return null
  const redirected = applyTemplateRedirect(url, await getState())
  if (!redirected || redirected === url) return null
  if (!rescue && !isAppProtocolRedirect(redirected)) return redirected
  const key = `${tabId}:${url}`
  if (!rescue && Date.now() - (recentNavigationRedirects.get(key) || 0) < 1500) return redirected
  recentNavigationRedirects.set(key, Date.now())
  if (recentNavigationRedirects.size > 80) recentNavigationRedirects.clear()
  await openRedirectInTab(tabId, redirected, tabLastGoodUrls.get(tabId))
  return redirected
}

async function redirectCurrent() {
  const tab = await activeTab()
  if (!tab?.url) return null
  const redirected = applyTemplateRedirect(tab.url, await getState())
  if (redirected) await openRedirectInTab(tab.id, redirected, tabLastGoodUrls.get(tab.id))
  return redirected
}

function bypassRegexForUrl(value) {
  const url = new URL(value)
  const serviceEntry = serviceForOriginal(url)
  const hosts = Array.from(new Set([url.hostname, ...(serviceEntry ? serviceEntry[1].originalHosts : [])])).filter(Boolean).map(escapeRegex).join('|')
  return `^https?://(${hosts})${escapeRegex(`${url.pathname}${url.search}`)}(?:#.*)?$`
}

function isBypassedUrl(value, state) {
  return (state.diagnostics.bypassedUrls ?? []).some(bypassed => {
    try { return new RegExp(bypassRegexForUrl(bypassed)).test(new URL(value).href) }
    catch { return value === bypassed }
  })
}

async function allowOriginalUrl(tabId, url) {
  const original = safeHttpUrl(url)
  if (!original) return null
  await withStateWrite(state => {
    state.diagnostics.bypassedUrls = [original, ...(state.diagnostics.bypassedUrls ?? []).filter(v => v !== original)].slice(0, 20)
  })
  try {
    const existing = await callApi(api.declarativeNetRequest, 'getSessionRules')
    const id = SESSION_RULE_ID_BASE + Math.max(1, Number(tabId || 1))
    await callApi(api.declarativeNetRequest, 'updateSessionRules', {
      removeRuleIds: existing.filter(r => r.id === id).map(r => r.id),
      addRules: [{ id, priority: 100, action: { type: 'allow' }, condition: { regexFilter: bypassRegexForUrl(original), resourceTypes: ['main_frame'] } }]
    })
  } catch {}
  return original
}

async function liftRedirectRulesForUrl(originalUrl) {
  const dnr = api.declarativeNetRequest
  if (!dnr?.getDynamicRules || !dnr?.updateDynamicRules) return () => {}
  const generationAtLift = ruleRebuildGeneration
  let lifted = []
  try {
    lifted = (await callApi(dnr, 'getDynamicRules')).filter(rule => {
      if (rule.action?.type !== 'redirect') return false
      try { return new RegExp(rule.condition?.regexFilter || '').test(originalUrl) } catch { return false }
    })
    if (lifted.length) await callApi(dnr, 'updateDynamicRules', { removeRuleIds: lifted.map(r => r.id), addRules: [] })
  } catch {}
  let restored = false
  return async () => {
    if (restored || !lifted.length) return
    restored = true
    if (!shouldRestoreLiftedRules(generationAtLift, ruleRebuildGeneration)) return
    try { await callApi(dnr, 'updateDynamicRules', { removeRuleIds: lifted.map(r => r.id), addRules: lifted }) }
    catch { await rebuildRules().catch(() => {}) }
  }
}

function restoreLiftedRulesForTab(tabId) {
  if (tabId === undefined) return
  const entry = liftedRuleRestore.get(tabId)
  if (!entry) return
  clearTimeout(entry.timer)
  liftedRuleRestore.delete(tabId)
  entry.restore()
}

async function navigateBypassedInTab(tabId, target, navigate) {
  restoreLiftedRulesForTab(tabId)
  const restore = await liftRedirectRulesForUrl(target)
  try { await navigate() }
  finally {
    liftedRuleRestore.set(tabId, { restore, timer: setTimeout(() => restoreLiftedRulesForTab(tabId), 2000) })
  }
  return target
}

async function openOriginalInTab(tabId, original) {
  const target = (await allowOriginalUrl(tabId, original).catch(() => null)) || original
  return navigateBypassedInTab(tabId, target, () => apiTabsUpdate(tabId, { url: target }))
}

async function openOriginalInNewTab(original) {
  const safeOriginal = safeHttpUrl(original)
  if (!safeOriginal) return null
  const created = await callApi(api.tabs, 'create', { url: 'about:blank', active: true })
  return created?.id !== undefined ? openOriginalInTab(created.id, safeOriginal) : callApi(api.tabs, 'create', { url: safeOriginal })
}

async function reverseCurrent() {
  const tab = await activeTab()
  if (!tab?.url) return null
  const reversed = reverseUrl(tab.url, await getState())
  if (reversed) await openOriginalInTab(tab.id, reversed)
  return reversed
}

async function bypassCurrent() {
  const tab = await activeTab()
  if (!tab?.url) return null
  const allowed = await allowOriginalUrl(tab.id, tab.url)
  if (allowed) await navigateBypassedInTab(tab.id, allowed, () => callApi(api.tabs, 'reload', tab.id))
  return allowed
}

async function clearBypasses() {
  const existing = await callApi(api.declarativeNetRequest, 'getSessionRules')
  const removeRuleIds = existing.filter(r => r.id >= SESSION_RULE_ID_BASE).map(r => r.id)
  await callApi(api.declarativeNetRequest, 'updateSessionRules', { removeRuleIds, addRules: [] })
  await withStateWrite(state => { state.diagnostics.bypassedUrls = [] })
  return { cleared: removeRuleIds.length }
}

async function createMenus() {
  if (!api.contextMenus || menusCreated) return
  if (menusCreating) return menusCreating
  menusCreating = (async () => {
    try { if (api.contextMenus.removeAll) await callApi(api.contextMenus, 'removeAll') } catch {}
    const items = [
      { id: 'freedirect-redirect', title: localized('menuRedirect', 'Freedirect: Redirect'), contexts: ['page', 'link'] },
      { id: 'freedirect-redirect-new-tab', title: localized('menuRedirectNewTab', 'Freedirect: Redirect in New Tab'), contexts: ['link'] },
      { id: 'freedirect-reverse', title: localized('menuOpenOriginal', 'Freedirect: Open original'), contexts: ['page', 'link'] },
      { id: 'freedirect-reverse-new-tab', title: localized('menuOpenOriginalNewTab', 'Freedirect: Open original in New Tab'), contexts: ['link'] },
      { id: 'freedirect-bypass', title: localized('menuBypass', 'Freedirect: Bypass this URL'), contexts: ['page'] },
      { id: 'freedirect-options', title: localized('menuSettings', 'Freedirect Settings'), contexts: ['action'] }
    ]
    menusCreated = true
    for (const item of items) {
      await new Promise(resolve => {
        try {
          const res = api.contextMenus.create(item, () => { lastRuntimeError(); resolve() })
          if (res?.then) res.then(resolve, resolve)
          else if (PROMISE_STYLE_API) resolve()
        } catch { resolve() }
      })
    }
  })()
  try { await menusCreating } finally { menusCreating = null }
}

async function ensureInitialized({ rebuildIfMissing = false } = {}) {
  const stored = await storageGet(['freedirectState'])
  if (!stored.freedirectState) await saveState(defaultState())
  else if (stored.freedirectState.schemaVersion !== 1) await saveState(migrateState(stored.freedirectState))
  try { await loadPublicInstances({ bundledOnly: true }) } catch {}
  if (!publicInstanceRefreshStarted) {
    publicInstanceRefreshStarted = true
    setTimeout(() => { loadPublicInstances().then(() => rebuildRules()).catch(() => {}) }, 0)
  }
  await createMenus()
  await updateCurrentActionIcon()
  if (rebuildIfMissing && api.declarativeNetRequest?.getDynamicRules) {
    const state = await getState()
    const existing = await callApi(api.declarativeNetRequest, 'getDynamicRules')
    if (state.globalEnabled && !existing.length && Object.values(state.services).some(s => s.enabled)) await rebuildRules()
  }
}

async function startSync() {
  syncPull().catch(() => {})
  try { api.alarms?.create?.('freedirect.sync', { periodInMinutes: SYNC_POLL_INTERVAL_MIN }) } catch {}
}

api.runtime.onInstalled.addListener(async () => { await ensureInitialized(); await rebuildRules(); await startSync() })
api.runtime.onStartup?.addListener(async () => { await ensureInitialized({ rebuildIfMissing: true }); await startSync() })
api.alarms?.onAlarm?.addListener(alarm => { if (alarm?.name === 'freedirect.sync') syncPull().catch(() => {}) })
api.storage?.onChanged?.addListener((changes, area) => { if (area === 'local' && changes?.freedirectSyncMeta) syncMetaCache = null })

api.tabs?.onActivated?.addListener(() => { updateCurrentActionIcon() })
api.tabs?.onUpdated?.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' || changeInfo.url || tab?.active) updateActionIconForTab(tab)
  try {
    if (changeInfo.url) await redirectNavigationUrl(tabId, changeInfo.url)
    const url = safeHttpUrl(tab?.url)
    if (url && !diagnoseUrl(url, await getState()).redirectUrl) tabLastGoodUrls.set(tabId, url)
  } catch {}
})
api.webNavigation?.onBeforeNavigate?.addListener(async details => {
  if (details.frameId !== 0 || details.tabId === undefined || !/^https?:/.test(details.url || '')) return
  try {
    scheduleFarsideFallbackTimer(details.tabId, details.url, await getState())
    await redirectNavigationUrl(details.tabId, details.url)
  } catch {}
})
api.webNavigation?.onHistoryStateUpdated?.addListener(async details => {
  if (details.frameId !== 0 || details.tabId === undefined || !/^https?:/.test(details.url || '')) return
  try { await redirectNavigationUrl(details.tabId, details.url, { rescue: true }) } catch {}
})
api.webNavigation?.onCompleted?.addListener(details => {
  if (details.frameId === 0 && details.tabId !== undefined) {
    clearFarsideFallbackTimer(details.tabId)
    restoreLiftedRulesForTab(details.tabId)
  }
})
api.webNavigation?.onErrorOccurred?.addListener(async details => {
  if (details.frameId !== 0 || details.tabId === undefined || !/^https?:/.test(details.url || '')) return
  clearFarsideFallbackTimer(details.tabId)
  restoreLiftedRulesForTab(details.tabId)
  if (/cancel|abort|interrupted|blocked/i.test(String(details.error || ''))) return
  try {
    const state = await getState()
    if (farsideFallbackRedirect(details.url, state)) scheduleFarsideFallbackTimer(details.tabId, details.url, state, FARSIDE_ERROR_FALLBACK_MS)
    else await redirectNavigationUrl(details.tabId, details.url, { rescue: true })
  } catch {}
})

api.contextMenus?.onClicked?.addListener(async (info, tab) => {
  const url = info.linkUrl || info.pageUrl || tab?.url
  const state = await getState()
  if (info.menuItemId === 'freedirect-options') return api.runtime.openOptionsPage()
  if (info.menuItemId === 'freedirect-bypass') return bypassCurrent()
  if (!url) return
  if (info.menuItemId === 'freedirect-redirect') {
    const target = applyTemplateRedirect(url, state)
    if (target) return openRedirectInTab(tab.id, target, tabLastGoodUrls.get(tab.id))
  }
  if (info.menuItemId === 'freedirect-redirect-new-tab') {
    const target = applyTemplateRedirect(url, state)
    if (target) return callApi(api.tabs, 'create', { url: target })
  }
  if (info.menuItemId === 'freedirect-reverse') {
    const orig = reverseUrl(url, state)
    if (orig) return openOriginalInTab(tab.id, orig)
  }
  if (info.menuItemId === 'freedirect-reverse-new-tab') {
    const orig = reverseUrl(url, state)
    if (orig) return openOriginalInNewTab(orig)
  }
})

api.commands?.onCommand?.addListener(command => {
  if (command === 'redirect-current') redirectCurrent()
  if (command === 'reverse-current') reverseCurrent()
  if (command === 'bypass-current') bypassCurrent()
})

api.runtime.onMessageExternal?.addListener((message, sender, sendResponse) => {
  ;(async () => {
    const name = message?.name ?? message?.type ?? ''
    if (name === 'freedirectRebuild' || name === 'rebuildRules') return { diagnostics: await rebuildRules() }
    return { ok: true, received: message ?? null }
  })().then(sendResponse, error => sendResponse({ error: String(error?.message ?? error) }))
  return true
})

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  ;(async () => {
    await ensureInitialized({ rebuildIfMissing: true })
    const state = await getState()
    switch (message?.type) {
      case 'getState':
        return { state, catalog: SERVICE_CATALOG, profiles: PROFILES, farside: { baseUrl: farsideBaseUrl(state), supportedFrontends: FARSIDE_FRONTEND_MAP } }
      case 'setGlobalEnabled': {
        await withStateWrite(s => { s.globalEnabled = Boolean(message.enabled) })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'setFarsideBaseUrl': {
        const url = normalizeInstanceOrigin(message.url)
        if (!url) throw new Error('Farside URL must be an HTTPS origin')
        await withStateWrite(s => { s.farsideBaseUrl = url })
        return { diagnostics: await rebuildRules(), farsideBaseUrl: url }
      }
      case 'setFarsideFallbackEnabled': {
        const enabled = Boolean(message.enabled)
        await withStateWrite(s => { s.farsideFallbackEnabled = enabled })
        return { farsideFallbackEnabled: enabled }
      }
      case 'updateService': {
        let updatedInstance = null
        await withStateWrite(s => {
          const current = s.services[message.serviceId]
          if (!current) throw new Error('Unknown service')
          s.services[message.serviceId] = normalizeServiceConfig(message.serviceId, current, message.patch)
          updatedInstance = s.services[message.serviceId].instance
        })
        if (message.patch?.enabled === true) await checkInstanceHealth(message.serviceId, updatedInstance).catch(() => null)
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'applyProfile': {
        await withStateWrite(s => { applyProfile(s, message.profile) })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'setAllServices': {
        const enabled = Boolean(message.enabled)
        await withStateWrite(s => {
          for (const svc of Object.values(s.services)) svc.enabled = enabled
          s.profile = 'manual'
        })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'resetState': {
        await withStateWrite(s => {
          for (const key of Object.keys(s)) delete s[key]
          Object.assign(s, defaultState())
        })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'addCustomInstance': {
        const instance = normalizeInstanceOrigin(message.instance)
        if (!instance) throw new Error('Custom instance must be an HTTPS URL')
        await withStateWrite(s => {
          const cfg = s.services[message.serviceId]
          if (!cfg) throw new Error('Unknown service')
          const frontend = message.frontend ?? cfg.frontend
          if (!(frontend in serviceFrontends(SERVICE_CATALOG[message.serviceId], cfg))) throw new Error('Unknown frontend')
          s.services[message.serviceId] = normalizeServiceConfig(message.serviceId, cfg, { customInstances: [instance, ...(cfg.customInstances ?? [])], frontend, instance })
        })
        return { diagnostics: await rebuildRules() }
      }
      case 'addCustomFrontend': {
        const id = sanitizeCustomFrontendId(message.frontendId || message.name)
        if (!id) throw new Error('Custom frontend needs a name')
        const instance = normalizeInstanceOrigin(message.instance)
        if (!instance) throw new Error('Custom frontend instance must be an HTTPS URL')
        await withStateWrite(s => {
          const cfg = s.services[message.serviceId]
          if (!cfg) throw new Error('Unknown service')
          const customFrontends = sanitizeCustomFrontends({ ...(cfg.customFrontends ?? {}), [id]: { name: message.name || id.replace(/^custom:/, ''), instances: [instance] } })
          s.services[message.serviceId] = normalizeServiceConfig(message.serviceId, cfg, { customFrontends, frontend: id, instance })
        })
        return { diagnostics: await rebuildRules() }
      }
      case 'removeCustomFrontend': {
        await withStateWrite(s => {
          const cfg = s.services[message.serviceId]
          if (!cfg) throw new Error('Unknown service')
          const id = sanitizeCustomFrontendId(String(message.frontendId || '').replace(/^custom:/, ''))
          if (!id || !cfg.customFrontends?.[id]) throw new Error('Unknown custom frontend')
          const customFrontends = { ...(cfg.customFrontends ?? {}) }
          delete customFrontends[id]
          const patch = { customFrontends }
          if (cfg.frontend === id) patch.frontend = SERVICE_CATALOG[message.serviceId].defaultFrontend
          s.services[message.serviceId] = normalizeServiceConfig(message.serviceId, cfg, patch)
        })
        return { diagnostics: await rebuildRules() }
      }
      case 'removeCustomInstance': {
        const instance = normalizeInstanceOrigin(message.instance)
        if (!instance) throw new Error('Custom instance must be an HTTPS URL')
        await withStateWrite(s => {
          const cfg = s.services[message.serviceId]
          if (!cfg) throw new Error('Unknown service')
          const customInstances = (cfg.customInstances ?? []).filter(v => v !== instance)
          const favoriteInstances = (cfg.favoriteInstances ?? []).filter(v => v !== instance)
          const frontends = serviceFrontends(SERVICE_CATALOG[message.serviceId], cfg)
          const frontend = cfg.frontend in frontends ? cfg.frontend : SERVICE_CATALOG[message.serviceId].defaultFrontend
          const patch = { customInstances, favoriteInstances }
          if (cfg.instance === instance) patch.instance = frontends[frontend].instances[0]
          s.services[message.serviceId] = normalizeServiceConfig(message.serviceId, cfg, patch)
        })
        return { diagnostics: await rebuildRules() }
      }
      case 'toggleFavoriteInstance': {
        const instance = normalizeInstanceOrigin(message.instance)
        if (!instance) throw new Error('Favorite instance must be an HTTPS URL')
        const favorites = await withStateWrite(s => {
          const cfg = s.services[message.serviceId]
          if (!cfg) throw new Error('Unknown service')
          const next = new Set(cfg.favoriteInstances ?? [])
          if (next.has(instance)) next.delete(instance)
          else next.add(instance)
          s.services[message.serviceId] = normalizeServiceConfig(message.serviceId, cfg, { favoriteInstances: Array.from(next) })
          return s.services[message.serviceId].favoriteInstances
        })
        return { favorites }
      }
      case 'checkInstanceHealth':
        return { health: await checkInstanceHealth(message.serviceId, message.instance) }
      case 'selectBestInstance':
        return { best: await selectBestInstance(message.serviceId) }
      case 'refreshPublicInstances':
        return { instances: await loadPublicInstances({ force: true }) }
      case 'rebuildRules':
        return { diagnostics: await rebuildRules() }
      case 'getRules':
        return { dynamicRules: await callApi(api.declarativeNetRequest, 'getDynamicRules'), sessionRules: await callApi(api.declarativeNetRequest, 'getSessionRules'), rulePreview: rulePreview(state) }
      case 'diagnoseUrl':
        return { diagnosis: diagnoseUrl(message.url, state) }
      case 'diagnoseUrls':
        return { diagnoses: (message.urls ?? []).slice(0, 200).map(url => diagnoseUrl(url, state)) }
      case 'diagnoseCurrent': {
        const tab = await activeTab()
        return { diagnosis: tab?.url ? diagnoseUrl(tab.url, state) : null }
      }
      case 'farsideFallbackForUrl':
        return { url: farsideFallbackRedirect(message.url, state) }
      case 'farsideForUrl':
        return { url: farsideRedirectForUrl(message.url, state) }
      case 'farsideCurrent': {
        const tab = await activeTab()
        return { url: tab?.url ? farsideRedirectForUrl(tab.url, state) : null }
      }
      case 'openFarsideCurrent': {
        const tab = await activeTab()
        const url = tab?.url ? farsideRedirectForUrl(tab.url, state) : null
        if (url && tab?.id !== undefined) await openRedirectInTab(tab.id, url, tabLastGoodUrls.get(tab.id))
        return { url }
      }
      case 'previewReverse':
        return { url: reverseUrl(message.url, state) }
      case 'redirectCurrent':
        return { url: await redirectCurrent() }
      case 'reverseCurrent':
        return { url: await reverseCurrent() }
      case 'bypassCurrent':
        return { url: await bypassCurrent() }
      case 'clearBypasses':
        return await clearBypasses()
      case 'addExclusion': {
        const pattern = normalizeExclusionPattern(message.pattern)
        if (!pattern) throw new Error('Enter a domain or URL path to exclude (e.g. instagram.com/specificpath)')
        await withStateWrite(s => { s.exclusions = Array.from(new Set([pattern, ...(s.exclusions ?? [])])).slice(0, 100) })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { pattern, diagnostics }
      }
      case 'removeExclusion': {
        const pattern = normalizeExclusionPattern(message.pattern) || String(message.pattern || '')
        await withStateWrite(s => { s.exclusions = (s.exclusions ?? []).filter(v => v !== pattern) })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'clearExclusions': {
        await withStateWrite(s => { s.exclusions = [] })
        const diagnostics = await rebuildRules()
        await updateCurrentActionIcon()
        return { diagnostics }
      }
      case 'exportState':
        return { exported: { format: 'freedirect-state', schemaVersion: state.schemaVersion, exportedAt: new Date().toISOString(), state } }
      case 'importState': {
        const importedState = message.state?.format === 'freedirect-state' ? message.state.state : message.state
        await withStateWrite(s => {
          for (const key of Object.keys(s)) delete s[key]
          Object.assign(s, migrateState(importedState))
        })
        return { diagnostics: await rebuildRules() }
      }
      case 'syncStatus':
        return await getSyncStatus()
      case 'syncSetEnabled':
        return await setSyncEnabled(message.enabled)
      case 'syncRemoveCloud':
        return await removeSyncCloud()
      case 'syncRefresh':
        return await syncPull({ manual: true })
      case 'syncResolve':
        return await syncResolve(message.direction)
      default:
        return { error: 'Unknown message type' }
    }
  })().then(sendResponse, error => sendResponse({ error: String(error?.message ?? error) }))
  return true
})
