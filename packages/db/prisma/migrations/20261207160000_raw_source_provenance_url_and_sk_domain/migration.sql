-- Align PostgreSQL Raw writer validation with TypeScript provenance URL relaxation and sk- domain fix:
--  1) Add raw_source_sk_secret_free_v1 using the exact same frozen ICANN TLD list (generated from tldts
--     via scripts/generate-icann-tld-list.mjs) and algorithm as TypeScript hasSkSecretToken, and wire it
--     into raw_source_text_secret_safe_v2 and raw_source_provider_company_name_valid_v2.
--  2) Add raw_source_url_decode_v1, raw_source_canonical_provenance_url_v1 (validation-only mirror of TS
--     isCanonicalProvenanceSourceUrl: http/https without default port, cleaned & C-sorted query, no fragment),
--     and raw_source_provider_source_url_valid_v1 (relaxed only for page-scraping providers
--     directory/trade_fair/channel_catalog/public_web/registry; fixed APIs & model_web_search stay on
--     raw_source_safe_https_url_v2).
--  3) Patch raw_source_provider_payload_valid_v2_legacy, discovery_v3_channel_catalog_payload_valid,
--     write_raw_source_record_v2, and write_raw_source_record_v2_legacy in place while preserving
--     SECURITY DEFINER, search_path, and privileges, followed by a self-check block.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL row_security = off;

-- 1) sk- secret detector: allow legitimate lowercase sk-xxx.<icann-tld> hostnames using the frozen
--    ICANN TLD list shared verbatim with apps/api/src/discovery/icann-tlds.ts; block real sk- keys,
--    key-prefix lookalikes, uppercase/underscore tokens, high-entropy segments, and non-ICANN suffixes.
CREATE OR REPLACE FUNCTION public.raw_source_sk_secret_free_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  pos integer := 1;
  val_len integer := char_length(p_value);
  m_start integer;
  m_end integer;
  token text;
  rest text;
  before_start integer;
  before_win text;
  after_win text;
  left_part text;
  right_part text;
  candidate_host text;
  tld text;
  allowed_tlds CONSTANT text[] := ARRAY[
    -- BEGIN FROZEN_ICANN_TLDS (tldts@7.6.4 + example, count=1447, sha256=8380b10e54dff78812a5a170fcde65a6e9907446ce1d1f471ec1ad98fdbaa04b)
    'aaa', 'aarp', 'abb', 'abbott', 'abbvie', 'abc', 'able', 'abogado', 'abudhabi', 'ac', 'academy',
    'accenture', 'accountant', 'accountants', 'aco', 'actor', 'ad', 'ads', 'adult', 'ae', 'aeg',
    'aero', 'aetna', 'af', 'afl', 'africa', 'ag', 'agakhan', 'agency', 'ai', 'aig', 'airbus',
    'airforce', 'airtel', 'akdn', 'al', 'alibaba', 'alipay', 'allfinanz', 'allstate', 'ally',
    'alsace', 'alstom', 'am', 'amazon', 'americanexpress', 'americanfamily', 'amex', 'amfam',
    'amica', 'amsterdam', 'analytics', 'android', 'anquan', 'anz', 'ao', 'aol', 'apartments', 'app',
    'apple', 'aq', 'aquarelle', 'ar', 'arab', 'aramco', 'archi', 'army', 'arpa', 'art', 'arte',
    'as', 'asda', 'asia', 'associates', 'at', 'athleta', 'attorney', 'au', 'auction', 'audi',
    'audible', 'audio', 'auspost', 'author', 'auto', 'autos', 'aw', 'aws', 'ax', 'axa', 'az',
    'azure', 'ba', 'baby', 'baidu', 'banamex', 'band', 'bank', 'bar', 'barcelona', 'barclaycard',
    'barclays', 'barefoot', 'bargains', 'baseball', 'basketball', 'bauhaus', 'bayern', 'bb', 'bbc',
    'bbt', 'bbva', 'bcg', 'bcn', 'bd', 'be', 'beats', 'beauty', 'beer', 'berlin', 'best', 'bestbuy',
    'bet', 'bf', 'bg', 'bh', 'bharti', 'bi', 'bible', 'bid', 'bike', 'bing', 'bingo', 'bio', 'biz',
    'bj', 'black', 'blackfriday', 'blockbuster', 'blog', 'bloomberg', 'blue', 'bm', 'bms', 'bmw',
    'bn', 'bnpparibas', 'bo', 'boats', 'boehringer', 'bofa', 'bom', 'bond', 'boo', 'book',
    'booking', 'bosch', 'bostik', 'boston', 'bot', 'boutique', 'box', 'br', 'bradesco',
    'bridgestone', 'broadway', 'broker', 'brother', 'brussels', 'bs', 'bt', 'build', 'builders',
    'business', 'buy', 'buzz', 'bv', 'bw', 'by', 'bz', 'bzh', 'ca', 'cab', 'cafe', 'cal', 'call',
    'calvinklein', 'cam', 'camera', 'camp', 'canon', 'capetown', 'capital', 'capitalone', 'car',
    'caravan', 'cards', 'care', 'career', 'careers', 'cars', 'casa', 'case', 'cash', 'casino',
    'cat', 'catering', 'catholic', 'cba', 'cbn', 'cbre', 'cc', 'cd', 'center', 'ceo', 'cern', 'cf',
    'cfa', 'cfd', 'cg', 'ch', 'chanel', 'channel', 'charity', 'chase', 'chat', 'cheap', 'chintai',
    'christmas', 'chrome', 'church', 'ci', 'cipriani', 'circle', 'cisco', 'citadel', 'citi',
    'citic', 'city', 'ck', 'cl', 'claims', 'cleaning', 'click', 'clinic', 'clinique', 'clothing',
    'cloud', 'club', 'clubmed', 'cm', 'cn', 'co', 'coach', 'codes', 'coffee', 'college', 'cologne',
    'com', 'commbank', 'community', 'company', 'compare', 'computer', 'comsec', 'condos',
    'construction', 'consulting', 'contact', 'contractors', 'cooking', 'cool', 'coop', 'corsica',
    'country', 'coupon', 'coupons', 'courses', 'cpa', 'cr', 'credit', 'creditcard', 'creditunion',
    'cricket', 'crown', 'crs', 'cruise', 'cruises', 'cu', 'cuisinella', 'cv', 'cw', 'cx', 'cy',
    'cymru', 'cyou', 'cz', 'dad', 'dance', 'data', 'date', 'dating', 'datsun', 'day', 'dclk', 'dds',
    'de', 'deal', 'dealer', 'deals', 'degree', 'delivery', 'dell', 'deloitte', 'delta', 'democrat',
    'dental', 'dentist', 'desi', 'design', 'dev', 'dhl', 'diamonds', 'diet', 'digital', 'direct',
    'directory', 'discount', 'discover', 'dish', 'diy', 'dj', 'dk', 'dm', 'dnp', 'do', 'docs',
    'doctor', 'dog', 'domains', 'dot', 'download', 'drive', 'dtv', 'dubai', 'dupont', 'durban',
    'dvag', 'dvr', 'dz', 'earth', 'eat', 'ec', 'eco', 'edeka', 'edu', 'education', 'ee', 'eg',
    'email', 'emerck', 'energy', 'engineer', 'engineering', 'enterprises', 'epson', 'equipment',
    'er', 'ericsson', 'erni', 'es', 'esq', 'estate', 'et', 'eu', 'eurovision', 'eus', 'events',
    'example', 'exchange', 'expert', 'exposed', 'express', 'extraspace', 'fage', 'fail',
    'fairwinds', 'faith', 'family', 'fan', 'fans', 'farm', 'farmers', 'fashion', 'fast', 'fedex',
    'feedback', 'ferrari', 'ferrero', 'fi', 'fidelity', 'fido', 'film', 'final', 'finance',
    'financial', 'fire', 'firestone', 'firmdale', 'fish', 'fishing', 'fit', 'fitness', 'fj', 'fk',
    'flickr', 'flights', 'flir', 'florist', 'flowers', 'fly', 'fm', 'fo', 'foo', 'food', 'football',
    'ford', 'forex', 'forsale', 'forum', 'foundation', 'fox', 'fr', 'free', 'fresenius', 'frl',
    'frogans', 'frontier', 'ftr', 'fujitsu', 'fun', 'fund', 'furniture', 'futbol', 'fyi', 'ga',
    'gal', 'gallery', 'gallo', 'gallup', 'game', 'games', 'gap', 'garden', 'gay', 'gb', 'gbiz',
    'gd', 'gdn', 'ge', 'gea', 'gent', 'genting', 'george', 'gf', 'gg', 'ggee', 'gh', 'gi', 'gift',
    'gifts', 'gives', 'giving', 'gl', 'glass', 'gle', 'global', 'globo', 'gm', 'gmail', 'gmbh',
    'gmo', 'gmx', 'gn', 'godaddy', 'gold', 'goldpoint', 'golf', 'goodyear', 'goog', 'google', 'gop',
    'got', 'gov', 'gp', 'gq', 'gr', 'grainger', 'graphics', 'gratis', 'green', 'gripe', 'grocery',
    'group', 'gs', 'gt', 'gu', 'gucci', 'guge', 'guide', 'guitars', 'guru', 'gw', 'gy', 'hair',
    'hamburg', 'hangout', 'haus', 'hbo', 'hdfc', 'hdfcbank', 'health', 'healthcare', 'help', 'here',
    'hermes', 'hiphop', 'hisamitsu', 'hitachi', 'hiv', 'hk', 'hkt', 'hm', 'hn', 'hockey',
    'holdings', 'holiday', 'homedepot', 'homegoods', 'homes', 'homesense', 'honda', 'horse',
    'hospital', 'host', 'hosting', 'hot', 'hotel', 'hotels', 'hotmail', 'house', 'how', 'hr',
    'hsbc', 'ht', 'hu', 'hughes', 'hyatt', 'hyundai', 'ibm', 'icbc', 'ice', 'icu', 'id', 'ie',
    'ieee', 'ifm', 'ikano', 'il', 'im', 'imamat', 'imdb', 'immo', 'immobilien', 'in', 'inc',
    'industries', 'infiniti', 'info', 'ing', 'ink', 'institute', 'insurance', 'insure', 'int',
    'international', 'intuit', 'investments', 'io', 'ipiranga', 'iq', 'ir', 'irish', 'is',
    'ismaili', 'ist', 'istanbul', 'it', 'itau', 'itv', 'jaguar', 'java', 'jcb', 'je', 'jeep',
    'jetzt', 'jewelry', 'jio', 'jll', 'jm', 'jmp', 'jnj', 'jo', 'jobs', 'joburg', 'jot', 'joy',
    'jp', 'jpmorgan', 'jprs', 'juegos', 'kaufen', 'kddi', 'ke', 'kerryhotels', 'kerryproperties',
    'kfh', 'kg', 'kh', 'ki', 'kia', 'kids', 'kim', 'kindle', 'kitchen', 'kiwi', 'km', 'kn', 'koeln',
    'komatsu', 'kosher', 'kp', 'kpmg', 'kpn', 'kr', 'krd', 'kred', 'kuokgroup', 'kw', 'ky', 'kyoto',
    'kz', 'la', 'lacaixa', 'lamborghini', 'lamer', 'land', 'landrover', 'lanxess', 'lasalle', 'lat',
    'latino', 'latrobe', 'law', 'lawyer', 'lb', 'lc', 'lds', 'lease', 'leclerc', 'lefrak', 'legal',
    'lego', 'lexus', 'lgbt', 'li', 'lidl', 'life', 'lifeinsurance', 'lifestyle', 'lighting', 'like',
    'lilly', 'limited', 'limo', 'lincoln', 'link', 'live', 'living', 'lk', 'llc', 'llp', 'loan',
    'loans', 'locker', 'locus', 'lol', 'london', 'lotte', 'lotto', 'love', 'lpl', 'lplfinancial',
    'lr', 'ls', 'lt', 'ltd', 'ltda', 'lu', 'lundbeck', 'luxe', 'luxury', 'lv', 'ly', 'ma', 'madrid',
    'maif', 'maison', 'makeup', 'man', 'management', 'mango', 'map', 'market', 'marketing',
    'markets', 'marriott', 'marshalls', 'mattel', 'mba', 'mc', 'mckinsey', 'md', 'me', 'med',
    'media', 'meet', 'melbourne', 'meme', 'memorial', 'men', 'menu', 'merck', 'merckmsd', 'mg',
    'mh', 'miami', 'microsoft', 'mil', 'mini', 'mint', 'mit', 'mitsubishi', 'mk', 'ml', 'mlb',
    'mls', 'mm', 'mma', 'mn', 'mo', 'mobi', 'mobile', 'moda', 'moe', 'moi', 'mom', 'monash',
    'money', 'monster', 'mormon', 'mortgage', 'moscow', 'moto', 'motorcycles', 'mov', 'movie', 'mp',
    'mq', 'mr', 'ms', 'msd', 'mt', 'mtn', 'mtr', 'mu', 'museum', 'music', 'mv', 'mw', 'mx', 'my',
    'mz', 'na', 'nab', 'nagoya', 'name', 'navy', 'nba', 'nc', 'ne', 'nec', 'net', 'netbank',
    'netflix', 'network', 'neustar', 'new', 'news', 'next', 'nextdirect', 'nexus', 'nf', 'nfl',
    'ng', 'ngo', 'nhk', 'ni', 'nico', 'nike', 'nikon', 'ninja', 'nissan', 'nissay', 'nl', 'no',
    'nokia', 'norton', 'now', 'nowruz', 'nowtv', 'np', 'nr', 'nra', 'nrw', 'ntt', 'nu', 'nyc', 'nz',
    'obi', 'observer', 'office', 'okinawa', 'olayan', 'olayangroup', 'ollo', 'om', 'omega', 'one',
    'ong', 'onion', 'onl', 'online', 'ooo', 'open', 'oracle', 'orange', 'org', 'organic', 'origins',
    'osaka', 'otsuka', 'ott', 'ovh', 'pa', 'page', 'panasonic', 'paris', 'pars', 'partners',
    'parts', 'party', 'pay', 'pccw', 'pe', 'pet', 'pf', 'pfizer', 'pg', 'ph', 'pharmacy', 'phd',
    'philips', 'phone', 'photo', 'photography', 'photos', 'physio', 'pics', 'pictet', 'pictures',
    'pid', 'pin', 'ping', 'pink', 'pioneer', 'pizza', 'pk', 'pl', 'place', 'play', 'playstation',
    'plumbing', 'plus', 'pm', 'pn', 'pnc', 'pohl', 'poker', 'politie', 'porn', 'post', 'pr',
    'praxi', 'press', 'prime', 'pro', 'prod', 'productions', 'prof', 'progressive', 'promo',
    'properties', 'property', 'protection', 'pru', 'prudential', 'ps', 'pt', 'pub', 'pw', 'pwc',
    'py', 'qa', 'qpon', 'quebec', 'quest', 'racing', 'radio', 're', 'read', 'realestate', 'realtor',
    'realty', 'recipes', 'red', 'redumbrella', 'rehab', 'reise', 'reisen', 'reit', 'reliance',
    'ren', 'rent', 'rentals', 'repair', 'report', 'republican', 'rest', 'restaurant', 'review',
    'reviews', 'rexroth', 'rich', 'richardli', 'ricoh', 'ril', 'rio', 'rip', 'ro', 'rocks', 'rodeo',
    'rogers', 'room', 'rs', 'rsvp', 'ru', 'rugby', 'ruhr', 'run', 'rw', 'rwe', 'ryukyu', 'sa',
    'saarland', 'safe', 'safety', 'sakura', 'sale', 'salon', 'samsclub', 'samsung', 'sandvik',
    'sandvikcoromant', 'sanofi', 'sap', 'sarl', 'sas', 'save', 'saxo', 'sb', 'sbi', 'sbs', 'sc',
    'scb', 'schaeffler', 'schmidt', 'scholarships', 'school', 'schule', 'schwarz', 'science',
    'scot', 'sd', 'se', 'search', 'seat', 'secure', 'security', 'seek', 'select', 'sener',
    'services', 'seven', 'sew', 'sex', 'sexy', 'sfr', 'sg', 'sh', 'shangrila', 'sharp', 'shell',
    'shia', 'shiksha', 'shoes', 'shop', 'shopping', 'shouji', 'show', 'si', 'silk', 'sina',
    'singles', 'site', 'sj', 'sk', 'ski', 'skin', 'sky', 'skype', 'sl', 'sling', 'sm', 'smart',
    'smile', 'sn', 'sncf', 'so', 'soccer', 'social', 'softbank', 'software', 'sohu', 'solar',
    'solutions', 'song', 'sony', 'soy', 'spa', 'space', 'sport', 'spot', 'sr', 'srl', 'ss', 'st',
    'stada', 'staples', 'star', 'statebank', 'statefarm', 'stc', 'stcgroup', 'stockholm', 'storage',
    'store', 'stream', 'studio', 'study', 'style', 'su', 'sucks', 'supplies', 'supply', 'support',
    'surf', 'surgery', 'suzuki', 'sv', 'swatch', 'swiss', 'sx', 'sy', 'sydney', 'systems', 'sz',
    'tab', 'taipei', 'talk', 'taobao', 'target', 'tatamotors', 'tatar', 'tattoo', 'tax', 'taxi',
    'tc', 'tci', 'td', 'tdk', 'team', 'tech', 'technology', 'tel', 'temasek', 'tennis', 'teva',
    'tf', 'tg', 'th', 'thd', 'theater', 'theatre', 'tiaa', 'tickets', 'tienda', 'tips', 'tires',
    'tirol', 'tj', 'tjmaxx', 'tjx', 'tk', 'tkmaxx', 'tl', 'tm', 'tmall', 'tn', 'to', 'today',
    'tokyo', 'tools', 'top', 'toray', 'toshiba', 'total', 'tours', 'town', 'toyota', 'toys', 'tr',
    'trade', 'trading', 'training', 'travel', 'travelers', 'travelersinsurance', 'trust', 'trv',
    'tt', 'tube', 'tui', 'tunes', 'tushu', 'tv', 'tvs', 'tw', 'tz', 'ua', 'ubank', 'ubs', 'ug',
    'uk', 'unicom', 'university', 'uno', 'uol', 'ups', 'us', 'uy', 'uz', 'va', 'vacations', 'vana',
    'vanguard', 'vc', 've', 'vegas', 'ventures', 'verisign', 'versicherung', 'vet', 'vg', 'vi',
    'viajes', 'video', 'vig', 'viking', 'villas', 'vin', 'vip', 'virgin', 'visa', 'vision', 'viva',
    'vivo', 'vlaanderen', 'vn', 'vodka', 'volvo', 'vote', 'voting', 'voto', 'voyage', 'vu', 'wales',
    'walmart', 'walter', 'wang', 'wanggou', 'watch', 'watches', 'weather', 'weatherchannel', 'web',
    'webcam', 'weber', 'website', 'wed', 'wedding', 'weibo', 'weir', 'wf', 'whoswho', 'wien',
    'wiki', 'williamhill', 'win', 'windows', 'wine', 'winners', 'wme', 'woodside', 'work', 'works',
    'world', 'wow', 'ws', 'wtc', 'wtf', 'xbox', 'xerox', 'xin', 'xn--11b4c3d', 'xn--1ck2e1b',
    'xn--1qqw23a', 'xn--2scrj9c', 'xn--30rr7y', 'xn--3bst00m', 'xn--3ds443g', 'xn--3e0b707e',
    'xn--3hcrj9c', 'xn--3pxu8k', 'xn--42c2d9a', 'xn--45br5cyl', 'xn--45brj9c', 'xn--45q11c',
    'xn--4dbrk0ce', 'xn--4gbrim', 'xn--54b7fta0cc', 'xn--55qw42g', 'xn--55qx5d',
    'xn--5su34j936bgsg', 'xn--5tzm5g', 'xn--6frz82g', 'xn--6qq986b3xl', 'xn--80adxhks',
    'xn--80ao21a', 'xn--80aqecdr1a', 'xn--80asehdb', 'xn--80aswg', 'xn--8y0a063a', 'xn--90a3ac',
    'xn--90ae', 'xn--90ais', 'xn--9dbq2a', 'xn--9et52u', 'xn--9krt00a', 'xn--b4w605ferd',
    'xn--bck1b9a5dre4c', 'xn--c1avg', 'xn--c2br7g', 'xn--cck2b3b', 'xn--cckwcxetd', 'xn--cg4bki',
    'xn--clchc0ea0b2g2a9gcd', 'xn--czr694b', 'xn--czrs0t', 'xn--czru2d', 'xn--d1acj3b', 'xn--d1alf',
    'xn--e1a4c', 'xn--eckvdtc9d', 'xn--efvy88h', 'xn--fct429k', 'xn--fhbei', 'xn--fiq228c5hs',
    'xn--fiq64b', 'xn--fiqs8s', 'xn--fiqz9s', 'xn--fjq720a', 'xn--flw351e', 'xn--fpcrj9c3d',
    'xn--fzc2c9e2c', 'xn--fzys8d69uvgm', 'xn--g2xx48c', 'xn--gckr3f0f', 'xn--gecrj9c',
    'xn--gk3at1e', 'xn--h2breg3eve', 'xn--h2brj9c', 'xn--h2brj9c8c', 'xn--hxt814e',
    'xn--i1b6b1a6a2e', 'xn--imr513n', 'xn--io0a7i', 'xn--j1aef', 'xn--j1amh', 'xn--j6w193g',
    'xn--jlq480n2rg', 'xn--jvr189m', 'xn--kcrx77d1x4a', 'xn--kprw13d', 'xn--kpry57d', 'xn--kput3i',
    'xn--l1acc', 'xn--lgbbat1ad8j', 'xn--mgb2ddes', 'xn--mgb9awbf', 'xn--mgba3a3ejt',
    'xn--mgba3a4f16a', 'xn--mgba3a4fra', 'xn--mgba7c0bbn0a', 'xn--mgbaam7a8h', 'xn--mgbab2bd',
    'xn--mgbah1a3hjkrd', 'xn--mgbai9a5eva00b', 'xn--mgbai9azgqp6j', 'xn--mgbayh7gpa', 'xn--mgbbh1a',
    'xn--mgbbh1a71e', 'xn--mgbc0a9azcg', 'xn--mgbca7dzdo', 'xn--mgbcpq6gpa1a',
    'xn--mgberp4a5d4a87g', 'xn--mgberp4a5d4ar', 'xn--mgbgu82a', 'xn--mgbi4ecexp', 'xn--mgbpl2fh',
    'xn--mgbqly7c0a67fbc', 'xn--mgbqly7cvafr', 'xn--mgbt3dhd', 'xn--mgbtf8fl', 'xn--mgbtx2b',
    'xn--mgbx4cd0ab', 'xn--mix082f', 'xn--mix891f', 'xn--mk1bu44c', 'xn--mxtq1m', 'xn--ngbc5azd',
    'xn--ngbe9e0a', 'xn--ngbrx', 'xn--nnx388a', 'xn--node', 'xn--nqv7f', 'xn--nqv7fs00ema',
    'xn--nyqy26a', 'xn--o3cw4h', 'xn--ogbpf8fl', 'xn--otu796d', 'xn--p1acf', 'xn--p1ai',
    'xn--pgbs0dh', 'xn--pssy2u', 'xn--q7ce6a', 'xn--q9jyb4c', 'xn--qcka1pmc', 'xn--qxa6a',
    'xn--qxam', 'xn--rhqv96g', 'xn--rovu88b', 'xn--rvc1e0am3e', 'xn--s9brj9c', 'xn--ses554g',
    'xn--t60b56a', 'xn--tckwe', 'xn--tiq49xqyj', 'xn--unup4y', 'xn--vermgensberater-ctb',
    'xn--vermgensberatung-pwb', 'xn--vhquv', 'xn--vuq861b', 'xn--w4r85el8fhu5dnra', 'xn--w4rs40l',
    'xn--wgbh1c', 'xn--wgbl6a', 'xn--xhq521b', 'xn--xkc2al3hye2a', 'xn--xkc2dl3a5ee0h',
    'xn--y9a3aq', 'xn--yfro4i67o', 'xn--ygbi2ammx', 'xn--zfr164b', 'xxx', 'xyz', 'yachts', 'yahoo',
    'yamaxun', 'yandex', 'ye', 'yodobashi', 'yoga', 'yokohama', 'you', 'youtube', 'yt', 'yun', 'za',
    'zappos', 'zara', 'zero', 'zip', 'zm', 'zone', 'zuerich', 'zw'
    -- END FROZEN_ICANN_TLDS
  ];
BEGIN
  IF p_value !~* 'sk-[a-z0-9_-]{6,}' THEN
    RETURN true;
  END IF;

  WHILE pos <= val_len LOOP
    m_start := regexp_instr(p_value, 'sk-[a-z0-9_-]{6,}', pos, 1, 0, 'i');
    IF m_start = 0 THEN
      RETURN true;
    END IF;
    m_end := regexp_instr(p_value, 'sk-[a-z0-9_-]{6,}', pos, 1, 1, 'i');
    IF m_start > 1
      AND public.raw_source_decimal_fold_v2(substr(p_value, m_start - 1, 1)) ~ '[[:alnum:]]'
    THEN
      pos := m_start + 1;
      CONTINUE;
    END IF;

    token := substr(p_value, m_start, m_end - m_start);
    IF token !~ '^sk-[a-z0-9-]{6,60}$'
      OR right(token, 1) = '-'
      OR token ~ '^sk-(proj|svcacct|ant|live|test|admin|org|sess|none|or-v1)-'
    THEN
      RETURN false;
    END IF;

    rest := substr(token, 4);
    IF (char_length(rest) >= 24 AND strpos(rest, '-') = 0)
      OR EXISTS (
        SELECT 1
        FROM unnest(string_to_array(rest, '-')) AS seg
        WHERE char_length(seg) >= 16 AND seg ~ '[0-9]'
      )
    THEN
      RETURN false;
    END IF;

    before_start := greatest(1, m_start - 255);
    before_win := substr(p_value, before_start, m_start - before_start);
    after_win := substr(p_value, m_end, 255);

    right_part := substring(after_win FROM '^((?:\.[A-Za-z0-9-]+)+)');
    IF right_part IS NULL
      OR right_part ~ '[A-Z]'
      OR substr(after_win, char_length(right_part) + 1, 1) = '_'
    THEN
      RETURN false;
    END IF;

    left_part := coalesce(substring(before_win FROM '([A-Za-z0-9.-]*)$'), '');
    IF left_part ~ '[A-Z]' THEN
      RETURN false;
    END IF;
    IF char_length(before_win) > char_length(left_part)
      AND substr(before_win, char_length(before_win) - char_length(left_part), 1) = '_'
    THEN
      RETURN false;
    END IF;

    candidate_host := left_part || token || right_part;
    IF char_length(candidate_host) > 253
      OR candidate_host !~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
      OR candidate_host ~ '\.(?:[0-9]+|0x[0-9a-f]*)$'
    THEN
      RETURN false;
    END IF;

    tld := substring(candidate_host FROM '\.([a-z0-9-]+)$');
    IF tld IS NULL OR NOT (tld = ANY(allowed_tlds)) THEN
      RETURN false;
    END IF;

    pos := m_start + 1;
  END LOOP;

  RETURN true;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_sk_secret_free_v1(text) FROM PUBLIC, app_user;

-- 2) Update raw_source_text_secret_safe_v2 & raw_source_provider_company_name_valid_v2
--    to share raw_source_sk_secret_free_v1 and explicit C0/C1 control char rejection.
CREATE OR REPLACE FUNCTION public.raw_source_text_secret_safe_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT octet_length(p_value) BETWEEN 1 AND 2048
    AND p_value !~ '[[:cntrl:]]'
    AND p_value !~ U&'[\0001-\001F\007F-\009F]'
    AND p_value !~* '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
    AND p_value !~* '(^|[^[:alnum:]])(bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe|john smith|alice van smith)($|[^[:alnum:]])'
    AND public.raw_source_sk_secret_free_v1(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_text_secret_safe_v2(text) FROM PUBLIC, app_user;

-- Align contact-safe phone separator matching with TS \s (include Unicode spaces such as U+00A0 NBSP).
CREATE OR REPLACE FUNCTION public.raw_source_text_contact_safe_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT public.raw_source_text_secret_safe_v2(p_value)
    AND public.raw_source_decimal_fold_v2(p_value)
      !~ U&'(^|[^[:alnum:]])([+]?[0-9][[:space:]().\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF-]*){7,}($|[^[:alnum:]])'
$function$;

REVOKE ALL ON FUNCTION public.raw_source_text_contact_safe_v2(text) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_provider_company_name_valid_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT octet_length(p_value) BETWEEN 1 AND 160
    AND normalize(p_value,NFKC) = p_value
    AND btrim(p_value) = p_value
    AND p_value ~ '^[[:alnum:]][[:alnum:] ._+&''(),/#:-]*$'
    AND cardinality(regexp_split_to_array(trim(p_value),'\s+')) <= 16
    AND p_value !~ '[[:cntrl:]]'
    AND p_value !~ U&'[\0001-\001F\007F-\009F]'
    AND p_value !~* '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
    AND p_value !~* '(^|[^[:alnum:]])(bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe|john smith|alice van smith)($|[^[:alnum:]])'
    AND public.raw_source_sk_secret_free_v1(p_value)
    AND p_value !~* '([a-z][a-z0-9+.-]*://|(^|[^[:alnum:]])www\.)'
    AND public.raw_source_decimal_fold_v2(p_value)
      !~ '(^|[^[:alnum:]])([+]?[0-9][ ()\.-]*){7,}($|[^[:alnum:]])'
$function$;

REVOKE ALL ON FUNCTION public.raw_source_provider_company_name_valid_v2(text) FROM PUBLIC, app_user;

-- 3) Bounded UTF-8 percent-decoder for canonical URL path and query validation.
CREATE OR REPLACE FUNCTION public.raw_source_url_decode_v1(
  p_value text,
  p_plus_as_space boolean
)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  src text := CASE WHEN p_plus_as_space THEN replace(p_value, '+', ' ') ELSE p_value END;
  hex_acc text := '';
  out_text text := '';
  pos integer := 1;
  len integer := char_length(src);
  ch text;
  hx text;
BEGIN
  IF strpos(src, '%') = 0 THEN
    RETURN src;
  END IF;
  WHILE pos <= len LOOP
    ch := substr(src, pos, 1);
    IF ch = '%' THEN
      IF pos + 2 > len THEN
        RETURN NULL;
      END IF;
      hx := substr(src, pos + 1, 2);
      IF hx !~ '^[0-9A-Fa-f]{2}$' THEN
        RETURN NULL;
      END IF;
      hex_acc := hex_acc || hx;
      pos := pos + 3;
    ELSE
      IF hex_acc <> '' THEN
        out_text := out_text || convert_from(decode(hex_acc, 'hex'), 'UTF8');
        hex_acc := '';
      END IF;
      out_text := out_text || ch;
      pos := pos + 1;
    END IF;
  END LOOP;
  IF hex_acc <> '' THEN
    out_text := out_text || convert_from(decode(hex_acc, 'hex'), 'UTF8');
  END IF;
  RETURN out_text;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_url_decode_v1(text, boolean) FROM PUBLIC, app_user;

-- 4) Validation-only canonical provenance source URL check (mirrors TS isCanonicalProvenanceSourceUrl).
--    Accepts already-cleaned http/https page URLs without default ports, fragments, credentials,
--    path session params, tracking/session query params, or unsorted query parameters.
CREATE OR REPLACE FUNCTION public.raw_source_canonical_provenance_url_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  q_pos integer;
  base_part text;
  query_part text;
  parts text[];
  host_part text;
  path_part text;
  cur_path text;
  next_path text;
  pass_idx integer;
  params text[];
  param text;
  eq_pos integer;
  raw_key text;
  raw_val text;
  dec_key text;
  dec_val text;
  key_ascii_lower text;
  key_base text;
  prev_key text := NULL;
  prev_val text := NULL;
  session_frag_re CONSTANT text := ';(jsessionid|phpsessid|aspsessionid[a-z0-9]*|oscsid|zenid|cfid|cftoken|sess(ion)?(id|key)?|sid|token|auth([_-]?token)?|nonce|csrf([_-]?token)?|xsrf([_-]?token)?|jwt|sig(nature)?)=';
  stripped_keys CONSTANT text[] := ARRAY[
    -- Tracking keys
    'fbclid','gclid','gbraid','wbraid','dclid','msclkid','twclid','li_fat_id',
    'ttclid','yclid','igshid','wickedid','srsltid','gad_source','gad_campaignid',
    'mc_cid','mc_eid','mkt_tok','_hsenc','_hsmi','hsctatracking','vero_id',
    'oly_anon_id','oly_enc_id','rb_clickid','s_cid','sc_cid','icid','ncid',
    '_ga','_gl','_gid','_gac','_ke','ref_src','ref_url','spm','from_spmid',
    -- Session & auth keys
    'jsessionid','phpsessid','aspsessionid','oscsid','zenid','sesskey',
    '_wpnonce','cfid','cftoken','sid','sessid','sess','s_id','connect.sid',
    'laravel_session','wp_session','__session','token','jwt','nonce','ticket',
    'sig','signature','hmac','apikey','secret','passwd','password','passwort',
    'pass','pwd','bearer','cookie'
  ];
BEGIN
  IF octet_length(p_value) NOT BETWEEN 1 AND 2048
    OR char_length(p_value) > 2048
    OR p_value ~ '[[:space:][:cntrl:]]'
    OR p_value ~ U&'[\0001-\001F\007F-\009F]'
    OR strpos(p_value, '#') > 0
    OR p_value ~* '^https?://[^/?#]*@'
    OR p_value ~* '%25'
    OR NOT public.raw_source_text_contact_safe_v2(p_value)
  THEN
    RETURN false;
  END IF;

  q_pos := strpos(p_value, '?');
  IF q_pos = 0 THEN
    base_part := p_value;
    query_part := NULL;
  ELSE
    base_part := substr(p_value, 1, q_pos - 1);
    query_part := substr(p_value, q_pos + 1);
    IF query_part = '' THEN
      RETURN false;
    END IF;
  END IF;

  -- Canonical URLs from WHATWG URL serialization always have lowercase http/https,
  -- lowercase domain with no default port (:80/:443 omitted) and an explicit '/' path.
  parts := regexp_match(
    base_part,
    '^https?://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(/[^?#]*)$'
  );
  IF parts IS NULL THEN
    RETURN false;
  END IF;

  host_part := parts[1];
  path_part := parts[2];

  IF char_length(host_part) > 253
    OR host_part ~ '\.(?:[0-9]+|0x[0-9a-f]*)$'
    OR NOT public.raw_source_text_contact_safe_v2(host_part)
  THEN
    RETURN false;
  END IF;

  -- Path checks: printable ASCII without WHATWG-encoded delimiters/backslashes (apostrophe ' is preserved),
  -- literal or %2e-encoded dot-segments, or path session parameters (;jsessionid=...).
  IF path_part !~ '^[\x21-\x7e]+$'
    OR path_part ~ '[\\<>"`{}]'
    OR path_part ~* '/(?:\.|%2e){1,2}(?:/|$)'
    OR translate(path_part, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ~ session_frag_re
  THEN
    RETURN false;
  END IF;

  -- Bounded percent-decode stability check on path (mirrors TS stableDecodedPath).
  cur_path := path_part;
  FOR pass_idx IN 1..6 LOOP
    IF cur_path ~ U&'[\0001-\001F\007F-\009F]'
      OR translate(cur_path, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ~ session_frag_re
      OR NOT public.raw_source_text_contact_safe_v2(cur_path)
    THEN
      RETURN false;
    END IF;
    next_path := public.raw_source_url_decode_v1(cur_path, false);
    IF next_path IS NULL THEN
      RETURN false;
    END IF;
    IF next_path = cur_path THEN
      IF cur_path ~* '%25' THEN
        RETURN false;
      END IF;
      EXIT;
    END IF;
    IF pass_idx = 6 THEN
      RETURN false;
    END IF;
    cur_path := next_path;
  END LOOP;

  IF query_part IS NULL THEN
    RETURN true;
  END IF;

  -- WHATWG URLSearchParams.toString() canonical charset & uppercase percent encoding.
  IF query_part !~ '^[A-Za-z0-9._*+%=&-]+$'
    OR query_part ~ '%[0-9A-Fa-f]?[a-f]'
    OR query_part ~* '%(20|2A|2D|2E|5F|3[0-9]|4[1-9A-F]|5[0-9A]|6[1-9A-F]|7[0-9A])'
  THEN
    RETURN false;
  END IF;

  params := regexp_split_to_array(query_part, '&');
  FOREACH param IN ARRAY params LOOP
    IF param = '' THEN
      RETURN false;
    END IF;
    eq_pos := strpos(param, '=');
    IF eq_pos = 0 THEN
      RETURN false;
    END IF;

    raw_key := substr(param, 1, eq_pos - 1);
    raw_val := substr(param, eq_pos + 1);
    IF strpos(raw_val, '=') > 0 THEN
      RETURN false;
    END IF;
    dec_key := public.raw_source_url_decode_v1(raw_key, true);
    dec_val := public.raw_source_url_decode_v1(raw_val, true);
    IF dec_key IS NULL OR dec_val IS NULL THEN
      RETURN false;
    END IF;
    IF strpos(dec_key, '%') > 0
      OR strpos(dec_val, '%') > 0
      OR dec_key ~ U&'[\0001-\001F\007F-\009F]'
      OR dec_val ~ U&'[\0001-\001F\007F-\009F]'
    THEN
      RETURN false;
    END IF;

    -- ASCII-only lowercasing (never Unicode case-fold e.g. Turkish İ) + strip trailing [...] array suffixes.
    key_ascii_lower := translate(dec_key, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
    key_base := regexp_replace(key_ascii_lower, '(\[[^]]*\])+$', '');
    IF key_base = ANY(stripped_keys)
      OR key_base ~ '^(utm_|hsa_|pk_|mtm_|matomo_|__cf_chl_|oauth|sso[_-])'
      OR key_ascii_lower ~ '(sess|sid|token|nonce|signature|sig|auth|secret|password|passwd|passwort|api[_-]?key|access[_-]?key|x-amz-|x-goog-|csrf|xsrf|credential|jwt|cookie|viewstate|eventvalidation)'
      OR key_base ~ '(^|[_.-])(pass|pwd|bearer|hmac|ticket|s_id|cfid|cftoken|zenid|oscsid|wpnonce)($|[_.-])'
    THEN
      RETURN false;
    END IF;

    IF translate(dec_val, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ~ session_frag_re THEN
      RETURN false;
    END IF;

    IF dec_key <> '' AND NOT public.raw_source_text_contact_safe_v2(dec_key) THEN
      RETURN false;
    END IF;
    IF dec_val <> '' AND NOT public.raw_source_text_contact_safe_v2(dec_val) THEN
      RETURN false;
    END IF;

    -- Must be sorted by (key, value) in deterministic C (Unicode codepoint) order.
    IF prev_key IS NOT NULL AND (
      dec_key COLLATE "C" < prev_key COLLATE "C"
      OR (dec_key COLLATE "C" = prev_key COLLATE "C" AND dec_val COLLATE "C" < prev_val COLLATE "C")
    ) THEN
      RETURN false;
    END IF;
    prev_key := dec_key;
    prev_val := dec_val;
  END LOOP;

  RETURN true;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_canonical_provenance_url_v1(text) FROM PUBLIC, app_user;

-- 5) Provider-scoped sourceUrl validator: page-scraping providers use canonical provenance URLs;
--    fixed API providers and model_web_search stay strictly on raw_source_safe_https_url_v2.
CREATE OR REPLACE FUNCTION public.raw_source_provider_source_url_valid_v1(
  p_provider_key text,
  p_value text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT CASE
    WHEN p_value IS NULL THEN false
    WHEN p_provider_key IN ('directory','trade_fair','channel_catalog','public_web','registry')
      THEN public.raw_source_canonical_provenance_url_v1(p_value)
    ELSE public.raw_source_safe_https_url_v2(p_value)
  END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_provider_source_url_valid_v1(text, text) FROM PUBLIC, app_user;

-- 6) Patch raw_source_provider_payload_valid_v2_legacy in place:
--    - provenance.sourceUrl -> raw_source_provider_source_url_valid_v1
--    - directory attributes.detail_url -> raw_source_canonical_provenance_url_v1
--    - domain -> also enforce raw_source_text_secret_safe_v2 (matches TS validDomain)
--    - model_web_search attributes.evidenceUrls stays on raw_source_safe_https_url_v2.
DO $patch_payload_legacy$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)'::regprocedure);
  prov_old text := $old$OR NOT public.raw_source_safe_https_url_v2(provenance->>'sourceUrl')$old$;
  prov_new text := $new$OR NOT public.raw_source_provider_source_url_valid_v1(p_provider_key, provenance->>'sourceUrl')$new$;
  detail_old text := $old$AND NOT public.raw_source_safe_https_url_v2(attributes->>'detail_url'))$old$;
  detail_new text := $new$AND NOT public.raw_source_canonical_provenance_url_v1(attributes->>'detail_url'))$new$;
  domain_old text := $old$OR p_payload->>'domain' !~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
    ))$old$;
  domain_new text := $new$OR p_payload->>'domain' !~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
      OR NOT public.raw_source_text_secret_safe_v2(p_payload->>'domain')
    ))$new$;
BEGIN
  IF length(definition) - length(replace(definition, prov_old, '')) <> length(prov_old)
    OR length(definition) - length(replace(definition, detail_old, '')) <> length(detail_old)
    OR length(definition) - length(replace(definition, domain_old, '')) <> length(domain_old)
  THEN
    RAISE EXCEPTION 'RAW_SOURCE_PAYLOAD_LEGACY_PATCH_TARGET_MISMATCH';
  END IF;
  definition := replace(definition, prov_old, prov_new);
  definition := replace(definition, detail_old, detail_new);
  definition := replace(definition, domain_old, domain_new);
  EXECUTE definition;
END
$patch_payload_legacy$;

REVOKE ALL ON FUNCTION public.raw_source_provider_payload_valid_v2_legacy(text, jsonb) FROM PUBLIC, app_user;

-- 7) Patch discovery_v3_channel_catalog_payload_valid in place so channel_catalog provenance
--    matches the page-scraping provider rule.
DO $patch_channel_catalog$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('public.discovery_v3_channel_catalog_payload_valid(jsonb)'::regprocedure);
  src_old text := $old$AND public.raw_source_safe_https_url_v2(p_payload #>> '{provenance,sourceUrl}'),$old$;
  src_new text := $new$AND public.raw_source_canonical_provenance_url_v1(p_payload #>> '{provenance,sourceUrl}'),$new$;
BEGIN
  IF length(definition) - length(replace(definition, src_old, '')) <> length(src_old) THEN
    RAISE EXCEPTION 'CHANNEL_CATALOG_PAYLOAD_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, src_old, src_new);
END
$patch_channel_catalog$;

REVOKE ALL ON FUNCTION public.discovery_v3_channel_catalog_payload_valid(jsonb) FROM PUBLIC, app_user;

-- 8) Patch write_raw_source_record_v2 (non-ACCEPTED receipt sourceUrl check) in place,
--    preserving SECURITY DEFINER, search_path, and app_user EXECUTE privilege.
DO $patch_writer_v2$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('public.write_raw_source_record_v2(jsonb)'::regprocedure);
  src_old text := $old$AND NOT public.raw_source_safe_https_url_v2(command_source_url))$old$;
  src_new text := $new$AND NOT public.raw_source_provider_source_url_valid_v1(p_command->>'providerKey', command_source_url))$new$;
BEGIN
  IF length(definition) - length(replace(definition, src_old, '')) <> length(src_old) THEN
    RAISE EXCEPTION 'WRITE_RAW_SOURCE_V2_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, src_old, src_new);
END
$patch_writer_v2$;

REVOKE ALL ON FUNCTION public.write_raw_source_record_v2(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.write_raw_source_record_v2(jsonb) TO app_user;

-- 9) Patch write_raw_source_record_v2_legacy in place:
--    - validate command_source_url via raw_source_provider_source_url_valid_v1
--    - extract source_host from ^https?:// (fixed APIs already rejected http:// above).
DO $patch_writer_legacy$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('public.write_raw_source_record_v2_legacy(jsonb)'::regprocedure);
  block_old text := $old$  IF command_source_url IS NOT NULL THEN
    IF NOT public.raw_source_safe_https_url_v2(command_source_url) THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID' USING ERRCODE='23514';
    END IF;
    source_host := lower(substring(command_source_url FROM '^https://([^/:?#]+)'));
  END IF;$old$;
  block_new text := $new$  IF command_source_url IS NOT NULL THEN
    IF NOT public.raw_source_provider_source_url_valid_v1(command_provider_key, command_source_url) THEN
      RAISE EXCEPTION 'RAW_SOURCE_WRITER_POLICY_BINDING_INVALID' USING ERRCODE='23514';
    END IF;
    source_host := lower(substring(command_source_url FROM '^https?://([^/:?#]+)'));
  END IF;$new$;
BEGIN
  IF length(definition) - length(replace(definition, block_old, '')) <> length(block_old) THEN
    RAISE EXCEPTION 'WRITE_RAW_SOURCE_LEGACY_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, block_old, block_new);
END
$patch_writer_legacy$;

REVOKE ALL ON FUNCTION public.write_raw_source_record_v2_legacy(jsonb) FROM PUBLIC, app_user;

-- 10) Migration self-check: verify SECURITY DEFINER, search_path, ACLs, and core URL/sk- invariants.
DO $self_check$
DECLARE
  fn RECORD;
  expected_cfg CONSTANT text[] := ARRAY['search_path=pg_catalog, public, pg_temp'];
BEGIN
  -- Security attributes on writer functions
  FOR fn IN
    SELECT p.proname, p.prosecdef, p.proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('write_raw_source_record_v2', 'write_raw_source_record_v2_legacy')
  LOOP
    IF NOT fn.prosecdef OR fn.proconfig IS DISTINCT FROM expected_cfg THEN
      RAISE EXCEPTION 'SELF_CHECK_SECURITY_ATTR_DRIFT:%', fn.proname;
    END IF;
  END LOOP;

  -- Privilege boundaries
  IF NOT has_function_privilege('app_user', 'public.write_raw_source_record_v2(jsonb)', 'EXECUTE')
    OR has_function_privilege('public', 'public.write_raw_source_record_v2(jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.write_raw_source_record_v2_legacy(jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_sk_secret_free_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_url_decode_v1(text,boolean)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_canonical_provenance_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_provider_source_url_valid_v1(text,text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_text_secret_safe_v2(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_text_contact_safe_v2(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_provider_company_name_valid_v2(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.discovery_v3_channel_catalog_payload_valid(jsonb)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'SELF_CHECK_PRIVILEGE_DRIFT';
  END IF;

  -- Canonical provenance URL invariants
  IF NOT public.raw_source_provider_source_url_valid_v1('directory', 'http://www.csaosz.hu/tagvallalatok/')
    OR NOT public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?p=10&printit=1')
    OR NOT public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?block_key=member')
    OR NOT public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/l''industrie/membres')
    OR NOT public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?p=1&s%C4%B0d=7')
    OR NOT public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?q=%EF%BD%9E&q=%F0%9F%98%80')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?printit=1&p=10')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?p=10&utm_source=x')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?p=10&sid=abc')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?token%5B%5D=SECRET')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?oscsid=abc123')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?_wpnonce=abc123')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?X-Amz-Signature=abc123')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/directory.php?p=1%3Bjsessionid%3DABC')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/a/%2e%2e/b')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?q=a%0Ab')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/123%C2%A04567')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?q=a=b')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://user@assoc.example/directory.php')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'http://www.csaosz.hu:80/tagvallalatok/')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?q=alice%40example.com')
    OR public.raw_source_provider_source_url_valid_v1('directory', 'https://assoc.example/list.php?q=info%40m%C3%BCller-bau.de')
    OR public.raw_source_provider_source_url_valid_v1('openstreetmap', 'http://overpass-api.de/api/interpreter')
    OR public.raw_source_provider_source_url_valid_v1('ted', 'https://api.ted.europa.eu/v3/notices/search?p=1')
    OR public.raw_source_provider_source_url_valid_v1('model_web_search', 'http://acme.example/about')
  THEN
    RAISE EXCEPTION 'SELF_CHECK_URL_RULE_FAILED';
  END IF;

  -- sk- secret & domain invariants
  IF NOT public.raw_source_text_secret_safe_v2('sk-health.com')
    OR NOT public.raw_source_text_secret_safe_v2('sk-strojarstvo.rs')
    OR NOT public.raw_source_text_secret_safe_v2('directory:sk-health.com')
    OR NOT public.raw_source_text_secret_safe_v2('https://www.sk-health.com/about')
    OR public.raw_source_text_secret_safe_v2('SK-HEALTH.COM')
    OR public.raw_source_text_secret_safe_v2('sk-123456')
    OR public.raw_source_text_secret_safe_v2('sk-proj-1234567890abcdef.com')
    OR public.raw_source_text_secret_safe_v2('sk-or-v1-abcdef123456.com')
    OR public.raw_source_text_secret_safe_v2('sk-abcdef123456.env')
    OR public.raw_source_text_secret_safe_v2('user@sk-health.com')
    OR public.raw_source_text_secret_safe_v2('xsk-a_sk-1234567890abcdef')
    OR public.raw_source_text_secret_safe_v2('Xsk-health_sk-1234567890abcdef')
    OR public.raw_source_text_secret_safe_v2('tsk-abc-sk-AbCdEf123456XyZ')
  THEN
    RAISE EXCEPTION 'SELF_CHECK_SK_RULE_FAILED';
  END IF;
END
$self_check$;

COMMIT;
