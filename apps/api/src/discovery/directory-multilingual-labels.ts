import { normalizeCountryValue } from './company-normalization';

/**
 * Centralized multilingual field label vocabulary and generic key-value / table-header
 * parser for deterministic directory card extraction.
 *
 * Organized strictly by language across 18 languages:
 * en, fr, de, it, es, pt, nl, sv, da, no, fi, pl, cs, hu, tr, ja, ko, zh.
 * Fax labels are tracked explicitly so callers always exclude fax numbers.
 */

export type DirectoryLabelLanguage =
  | 'en'
  | 'fr'
  | 'de'
  | 'it'
  | 'es'
  | 'pt'
  | 'nl'
  | 'sv'
  | 'da'
  | 'no'
  | 'fi'
  | 'pl'
  | 'cs'
  | 'hu'
  | 'tr'
  | 'ja'
  | 'ko'
  | 'zh';

export type DirectoryFieldKind =
  | 'company'
  | 'website'
  | 'address'
  | 'street'
  | 'postalCode'
  | 'city'
  | 'region'
  | 'country'
  | 'phone'
  | 'fax'
  | 'email'
  | 'person'
  | 'firstName'
  | 'lastName'
  | 'title';

export type LanguageFieldLabels = Readonly<Record<DirectoryFieldKind, readonly string[]>>;

export const SUPPORTED_LABEL_LANGUAGES: readonly DirectoryLabelLanguage[] = Object.freeze([
  'en', 'fr', 'de', 'it', 'es', 'pt', 'nl', 'sv', 'da', 'no', 'fi', 'pl', 'cs', 'hu', 'tr', 'ja', 'ko', 'zh',
]);

export const MULTILINGUAL_DIRECTORY_LABELS: Readonly<Record<DirectoryLabelLanguage, LanguageFieldLabels>> = Object.freeze({
  en: {
    company: ['company', 'company name', 'member', 'member name', 'organization', 'organisation', 'business', 'business name', 'firm', 'firm name', 'name'],
    website: ['website', 'web site', 'web', 'homepage', 'home page', 'url', 'official website', 'company website', 'visit website', 'visit the website', 'visit our website', 'visit their website', 'view website', 'go to website'],
    address: ['address', 'company address', 'registered address', 'business address', 'postal address', 'mailing address', 'office address', 'head office', 'headquarters', 'location', 'street address', 'physical address', 'factory address'],
    street: ['street', 'street address', 'street name', 'address line 1', 'address 1', 'po box', 'p.o. box', 'box'],
    postalCode: ['postal code', 'postcode', 'post code', 'zip', 'zip code', 'zipcode', 'eircode'],
    city: ['city', 'town', 'locality', 'post town', 'municipality', 'suburb'],
    region: ['state', 'province', 'region', 'county', 'territory', 'state/province', 'province/state', 'state/region'],
    country: ['country', 'nation'],
    phone: ['phone', 'phone number', 'phone no', 'telephone', 'tel', 'direct', 'direct dial', 'switchboard', 'mobile', 'mob', 'cell', 'cell phone', 'secondary phone', 'alternate phone', 'toll free', 'toll-free', 'office phone', 'main phone'],
    fax: ['fax', 'fax number', 'facsimile', 'telefax'],
    email: ['email', 'e-mail', 'email address', 'e-mail address', 'mail'],
    person: [
      'contact', 'contact person', 'contact name', 'representative', 'key contact',
      'member representative', 'primary contact', 'main contact', 'contact representative',
      'company contact', 'company contacts', 'member contact', 'member contacts',
      'additional contact', 'additional contacts',
    ],
    firstName: ['first name', 'given name', 'forename'],
    lastName: ['last name', 'surname', 'family name'],
    title: ['title', 'job title', 'role', 'position', 'designation', 'function'],
  },
  fr: {
    company: ['entreprise', 'société', 'raison sociale', 'nom de la société', 'membre', 'adhérent', 'organisme'],
    website: ['site web', 'site internet', 'site', 'page web', 'visiter le site', 'voir le site', 'accéder au site', 'lien site'],
    address: ['adresse', 'adresse postale', 'siège social', 'siège', 'localisation', 'coordonnées postales'],
    street: ['rue', 'voie', 'avenue', 'boulevard', 'boîte postale', 'bp'],
    postalCode: ['code postal', 'cp', 'c.p.'],
    city: ['ville', 'commune', 'localité', 'cité'],
    region: ['région', 'département', 'canton', 'province'],
    country: ['pays'],
    phone: ['téléphone', 'telephone', 'tél', 'tel', 'tél.', 'portable', 'mobile', 'standard', 'ligne directe'],
    fax: ['fax', 'télécopie', 'telecopie', 'téléfax', 'telefax'],
    email: ['e-mail', 'email', 'courriel', 'mél', 'mel', 'mail', 'adresse mail', 'adresse e-mail', 'adresse email'],
    person: ['contact', 'nom du contact', 'interlocuteur', 'interlocutrice', 'responsable', 'représentant', 'personne de contact'],
    firstName: ['prénom', 'prenom'],
    lastName: ['nom', 'nom de famille'],
    title: ['poste', 'fonction', 'titre', 'qualité', 'rôle'],
  },
  de: {
    company: ['firma', 'unternehmen', 'mitglied', 'mitglieder', 'firmenname', 'organisation', 'betrieb'],
    website: ['webseite', 'website', 'homepage', 'internet', 'internetseite', 'web', 'zur webseite', 'zur website', 'webseite besuchen', 'website besuchen'],
    address: ['adresse', 'anschrift', 'postanschrift', 'geschäftsadresse', 'firmenadresse', 'standort', 'sitz'],
    street: ['straße', 'strasse', 'str', 'straße/nr', 'strasse/nr', 'straße und hausnummer', 'postfach'],
    postalCode: ['plz', 'postleitzahl'],
    city: ['ort', 'stadt', 'ort/stadt', 'stadt/ort', 'gemeinde', 'wohnort'],
    region: ['bundesland', 'region', 'kanton', 'provinz', 'landkreis'],
    country: ['land', 'staat'],
    phone: ['telefon', 'telefonnummer', 'tel', 'tel.', 'mobil', 'mobiltelefon', 'handy', 'durchwahl', 'zentrale', 'fon'],
    fax: ['fax', 'telefax', 'faxnummer'],
    email: ['e-mail', 'email', 'mail', 'e-mail-adresse', 'email-adresse'],
    person: ['ansprechpartner', 'ansprechpartnerin', 'kontaktperson', 'ansprechperson', 'kontakt', 'vertreter', 'vertreterin'],
    firstName: ['vorname'],
    lastName: ['nachname', 'familienname', 'zuname'],
    title: ['funktion', 'position', 'position/funktion', 'titel', 'berufsbezeichnung', 'abteilung/funktion'],
  },
  it: {
    company: ['azienda', 'società', 'ragione sociale', 'impresa', 'ditta', 'socio', 'associato', 'denominazione'],
    website: ['sito web', 'sito internet', 'sito web aziendale', 'sito aziendale', 'sito', 'web', 'pagina web', 'visita il sito', 'visita il sito web', 'vai al sito', 'vai al sito web'],
    address: ['indirizzo', 'sede', 'sede legale', 'sede operativa', 'recapito'],
    street: ['via', 'viale', 'piazza', 'corso', 'strada'],
    postalCode: ['cap', 'c.a.p.', 'codice postale'],
    city: ['città', 'citta', 'comune', 'località', 'localita'],
    region: ['regione', 'provincia', 'prov', 'prov.'],
    country: ['paese', 'nazione', 'stato'],
    phone: ['telefono', 'tel', 'tel.', 'cellulare', 'cell', 'mobile', 'centralino'],
    fax: ['fax', 'telefax'],
    email: ['email', 'e-mail', 'mail', 'posta elettronica', 'pec'],
    person: ['referente', 'contatto', 'persona di contatto', 'rappresentante', 'responsabile'],
    firstName: ['nome'],
    lastName: ['cognome'],
    title: ['ruolo', 'carica', 'qualifica', 'funzione', 'posizione', 'mansione'],
  },
  es: {
    company: ['empresa', 'razón social', 'compañía', 'miembro', 'asociado', 'asociada', 'entidad', 'organización'],
    website: ['sitio web', 'página web', 'pagina web', 'web', 'visitar sitio', 'visitar el sitio', 'visitar sitio web', 'ver web'],
    address: ['dirección', 'direccion', 'domicilio', 'sede', 'ubicación', 'ubicacion'],
    street: ['calle', 'vía', 'avenida', 'apartado'],
    postalCode: ['código postal', 'codigo postal', 'cp', 'c.p.'],
    city: ['ciudad', 'localidad', 'población', 'poblacion', 'municipio'],
    region: ['provincia', 'región', 'region', 'comunidad', 'comunidad autónoma', 'estado'],
    country: ['país', 'pais'],
    phone: ['teléfono', 'telefono', 'tel', 'tel.', 'tfno', 'móvil', 'movil', 'celular'],
    fax: ['fax', 'telefax'],
    email: ['correo', 'correo electrónico', 'correo electronico', 'e-mail', 'email', 'mail'],
    person: ['contacto', 'persona de contacto', 'representante', 'responsable'],
    firstName: ['nombre'],
    lastName: ['apellido', 'apellidos'],
    title: ['cargo', 'puesto', 'función', 'funcion', 'posición', 'rol'],
  },
  pt: {
    company: ['empresa', 'razão social', 'associado', 'associada', 'associados', 'entidade', 'organização'],
    website: ['site', 'website', 'web', 'página web', 'visitar site', 'visitar o site', 'visite o site', 'acessar o site', 'acesse o site'],
    address: ['endereço', 'endereco', 'morada', 'sede', 'localização', 'localizacao'],
    street: ['rua', 'logradouro', 'avenida'],
    postalCode: ['cep', 'código postal', 'codigo postal'],
    city: ['cidade', 'município', 'municipio', 'localidade', 'concelho'],
    region: ['estado', 'uf', 'região', 'regiao', 'distrito', 'província'],
    country: ['país', 'pais'],
    phone: ['telefone', 'tel', 'tel.', 'fone', 'telemóvel', 'telemovel', 'celular', 'contacto telefónico'],
    fax: ['fax', 'telefax'],
    email: ['e-mail', 'email', 'mail', 'correio eletrónico', 'correio eletrônico', 'e-mail público', 'e-mail corporativo', 'e-mail comercial'],
    person: ['contato', 'contacto', 'responsável', 'responsavel', 'representante', 'pessoa de contacto'],
    firstName: ['primeiro nome', 'nome próprio'],
    lastName: ['sobrenome', 'apelido'],
    title: ['cargo', 'função', 'funcao', 'posição'],
  },
  nl: {
    company: ['bedrijf', 'bedrijfsnaam', 'naam', 'lid', 'organisatie', 'onderneming'],
    website: ['website', 'web', 'homepage', 'bezoek website', 'bezoek de website', 'naar de website', 'bekijk de website'],
    address: ['adres', 'bezoekadres', 'postadres', 'vestigingsadres', 'locatie'],
    street: ['straat', 'straatnaam', 'postbus'],
    postalCode: ['postcode', 'post code'],
    city: ['plaats', 'plaatsnaam', 'woonplaats', 'stad', 'gemeente'],
    region: ['provincie', 'regio'],
    country: ['land'],
    phone: ['telefoon', 'telefoonnummer', 'tel', 'tel.', 'mobiel', 'gsm'],
    fax: ['fax', 'telefax', 'faxnummer'],
    email: ['e-mail', 'email', 'e-mailadres', 'emailadres', 'mail'],
    person: ['contactpersoon', 'vertegenwoordiger', 'contact'],
    firstName: ['voornaam'],
    lastName: ['achternaam', 'familienaam'],
    title: ['functie', 'rol', 'positie', 'titel'],
  },
  sv: {
    company: ['namn', 'företag', 'företagsnamn', 'medlem', 'medlemsföretag', 'organisation', 'bolag'],
    website: ['hemsida', 'webbplats', 'webbsida', 'webb', 'website', 'besök hemsida'],
    address: ['adress', 'besöksadress', 'postadress', 'utdelningsadress', 'gatuadress'],
    street: ['gatuadress', 'gata', 'box', 'postbox'],
    postalCode: ['postnr', 'postnr.', 'postnummer'],
    city: ['ort', 'postort', 'stad', 'kommun'],
    region: ['län', 'region', 'landskap'],
    country: ['land'],
    phone: ['telefon', 'telefonnummer', 'tel', 'tel.', 'tfn', 'mobil', 'mobiltelefon', 'växel'],
    fax: ['fax', 'telefax'],
    email: ['e-post', 'epost', 'e-postadress', 'mejl', 'e-mail', 'email'],
    person: ['kontaktperson', 'kontakt', 'representant'],
    firstName: ['förnamn'],
    lastName: ['efternamn'],
    title: ['befattning', 'titel', 'roll', 'position'],
  },
  da: {
    company: ['virksomhed', 'firma', 'firmanavn', 'medlem', 'navn', 'selskab'],
    website: ['hjemmeside', 'webside', 'website', 'web', 'netsted', 'besøg hjemmeside', 'besøg hjemmesiden', 'se hjemmeside'],
    address: ['adresse', 'postadresse', 'besøgsadresse', 'forretningsadresse'],
    street: ['gade', 'vej', 'gadenavn', 'postboks'],
    postalCode: ['postnr', 'postnr.', 'postnummer'],
    city: ['by', 'postby', 'kommune'],
    region: ['region', 'amt'],
    country: ['land'],
    phone: ['telefon', 'telefonnummer', 'tlf', 'tlf.', 'tel', 'mobil', 'mobiltelefon', 'direkte'],
    fax: ['fax', 'telefax'],
    email: ['e-mail', 'email', 'mail', 'e-post'],
    person: ['kontaktperson', 'kontakt', 'repræsentant'],
    firstName: ['fornavn'],
    lastName: ['efternavn'],
    title: ['stilling', 'titel', 'rolle', 'funktion'],
  },
  no: {
    company: ['bedrift', 'selskap', 'firma', 'firmanavn', 'medlem', 'navn', 'organisasjon'],
    website: ['nettside', 'nettsted', 'hjemmeside', 'web', 'website'],
    address: ['adresse', 'besøksadresse', 'postadresse', 'forretningsadresse'],
    street: ['gateadresse', 'gate', 'postboks'],
    postalCode: ['postnr', 'postnr.', 'postnummer'],
    city: ['poststed', 'sted', 'by', 'kommune'],
    region: ['fylke', 'region'],
    country: ['land'],
    phone: ['telefon', 'telefonnummer', 'tlf', 'tlf.', 'tel', 'mobil', 'mobiltelefon', 'sentralbord'],
    fax: ['fax', 'telefax', 'telefaks', 'faks'],
    email: ['e-post', 'epost', 'e-postadresse', 'e-mail', 'email'],
    person: ['kontaktperson', 'kontakt', 'representant'],
    firstName: ['fornavn'],
    lastName: ['etternavn'],
    title: ['stilling', 'tittel', 'rolle', 'funksjon'],
  },
  fi: {
    company: ['yritys', 'yrityksen nimi', 'jäsen', 'jäsenyritys', 'nimi', 'organisaatio'],
    website: ['verkkosivu', 'verkkosivusto', 'verkkosivut', 'kotisivu', 'kotisivut', 'nettisivu', 'nettisivut', 'sivusto', 'www', 'web'],
    address: ['osoite', 'käyntiosoite', 'postiosoite', 'toimipaikka'],
    street: ['katuosoite', 'katu', 'pl', 'postilokero'],
    postalCode: ['postinumero', 'postinro'],
    city: ['postitoimipaikka', 'paikkakunta', 'kaupunki', 'kunta'],
    region: ['maakunta', 'alue', 'lääni'],
    country: ['maa'],
    phone: ['puhelin', 'puhelinnumero', 'puh', 'puh.', 'gsm', 'matkapuhelin', 'vaihde'],
    fax: ['faksi', 'fax', 'telefax'],
    email: ['sähköposti', 'sähköpostiosoite', 'e-mail', 'email'],
    person: ['yhteyshenkilö', 'yhteyshenkilo', 'edustaja'],
    firstName: ['etunimi'],
    lastName: ['sukunimi'],
    title: ['tehtävä', 'tehtävänimike', 'nimike', 'titteli', 'asema', 'rooli'],
  },
  pl: {
    company: ['firma', 'nazwa firmy', 'nazwa', 'przedsiębiorstwo', 'członek', 'organizacja', 'instytucja'],
    website: ['strona www', 'strona internetowa', 'www', 'witryna', 'strona'],
    address: ['adres', 'adres siedziby', 'siedziba', 'adres korespondencyjny'],
    street: ['ulica', 'ul', 'ul.'],
    postalCode: ['kod pocztowy', 'kod'],
    city: ['miasto', 'miejscowość', 'miejscowosc'],
    region: ['województwo', 'wojewodztwo', 'region', 'powiat'],
    country: ['kraj', 'państwo'],
    phone: ['telefon', 'nr telefonu', 'numer telefonu', 'tel', 'tel.', 'kom', 'komórka', 'telefon kontaktowy'],
    fax: ['fax', 'faks', 'telefax'],
    email: ['e-mail', 'email', 'mail', 'adres e-mail', 'poczta'],
    person: ['imię i nazwisko', 'imie i nazwisko', 'osoba kontaktowa', 'osoba do kontaktu', 'kontakt', 'przedstawiciel', 'reprezentant', 'członek stowarzyszenia', 'czlonek stowarzyszenia', 'członek zarządu', 'czlonek zarzadu'],
    firstName: ['imię', 'imie'],
    lastName: ['nazwisko'],
    title: ['stanowisko', 'nazwa stanowiska', 'funkcja', 'tytuł', 'rola'],
  },
  cs: {
    company: ['firma', 'název firmy', 'společnost', 'název', 'člen', 'organizace'],
    website: ['web', 'webové stránky', 'internet', 'www', 'stránky'],
    address: ['adresa', 'adresa firmy', 'sídlo', 'korespondenční adresa', 'provozovna'],
    street: ['ulice', 'ul', 'ul.'],
    postalCode: ['psč', 'psc', 'poštovní směrovací číslo'],
    city: ['město', 'mesto', 'obec', 'místo'],
    region: ['kraj', 'region', 'okres'],
    country: ['země', 'zeme', 'stát', 'stat'],
    phone: ['telefon', 'tel', 'tel.', 'mobil', 'mobilní telefon', 'ústředna'],
    fax: ['fax', 'telefax'],
    email: ['e-mail', 'email', 'mail'],
    person: ['kontaktní osoba', 'kontaktni osoba', 'kontakt', 'zástupce', 'jméno a příjmení'],
    firstName: ['jméno', 'jmeno', 'křestní jméno'],
    lastName: ['příjmení', 'prijmeni'],
    title: ['funkce', 'pozice', 'pracovní pozice', 'titul', 'role'],
  },
  hu: {
    company: ['cég', 'cégnév', 'vállalat', 'tagvállalat', 'szervezet', 'név'],
    website: ['honlap', 'weboldal', 'web', 'website', 'internet', 'www'],
    address: ['cím', 'székhely', 'postacím', 'telephely'],
    street: ['utca', 'út'],
    postalCode: ['irányítószám', 'irsz'],
    city: ['város', 'település', 'helység'],
    region: ['megye', 'vármegye', 'régió'],
    country: ['ország'],
    phone: ['telefon', 'telefonszám', 'tel', 'tel.', 'mobil'],
    fax: ['fax', 'telefax'],
    email: ['e-mail', 'email', 'mail'],
    person: ['kapcsolattartó', 'kontakt', 'képviselő'],
    firstName: ['keresztnév', 'utónév'],
    lastName: ['vezetéknév', 'családnév'],
    title: ['beosztás', 'pozíció', 'titulus'],
  },
  tr: {
    company: ['firma', 'firma adı', 'şirket', 'şirket adı', 'üye', 'kurum', 'unvan'],
    website: ['web', 'web sitesi', 'website', 'internet sitesi', 'site'],
    address: ['adres', 'adresi', 'açık adres', 'merkez adres', 'fabrika adresi', 'iletişim adresi'],
    street: ['cadde', 'sokak', 'mahalle'],
    postalCode: ['posta kodu'],
    city: ['ilçe', 'ilce', 'şehir', 'sehir'],
    region: ['il', 'bölge', 'bolge'],
    country: ['ülke', 'ulke'],
    phone: ['telefon', 'tel', 'tel.', 'gsm', 'cep', 'cep tel', 'cep telefonu', 'santral'],
    fax: ['faks', 'fax', 'belgegeçer', 'telefaks'],
    email: ['e-posta', 'eposta', 'e-mail', 'email', 'mail'],
    person: ['yetkili', 'yetkili kişi', 'iletişim kişisi', 'temsilci', 'ad soyad', 'adı soyadı'],
    firstName: ['ad', 'adı'],
    lastName: ['soyad', 'soyadı'],
    title: ['görev', 'görevi', 'ünvan', 'ünvanı', 'pozisyon'],
  },
  ja: {
    company: ['会社名', '企業名', '社名', '会員名', '法人名', '名称', '団体名'],
    website: ['ホームページ', 'ウェブサイト', '公式サイト', 'hp', 'url', 'webサイト'],
    address: ['住所', '所在地', '本社所在地', '本社住所', '事務所所在地'],
    street: ['番地', '町名・番地'],
    postalCode: ['郵便番号', '〒'],
    city: ['市区町村', '市町村', '都市'],
    region: ['都道府県', '県', '地域'],
    country: ['国', '国名'],
    phone: ['電話', '電話番号', 'tel', '代表電話', '携帯', '直通'],
    fax: ['fax', 'ファックス', 'ファクス'],
    email: ['メール', 'メールアドレス', 'e-mail', 'email'],
    person: ['担当者', '担当者名', '連絡先担当者', '代表者', '氏名'],
    firstName: ['名'],
    lastName: ['姓'],
    title: ['役職', '職位', '肩書', '肩書き', '部署・役職'],
  },
  ko: {
    company: ['회사명', '기업명', '업체명', '회원사', '상호', '기관명', '단체명'],
    website: ['홈페이지', '웹사이트', '웹', 'url', '사이트'],
    address: ['주소', '소재지', '본사주소', '사업장주소'],
    street: ['도로명', '상세주소'],
    postalCode: ['우편번호'],
    city: ['도시', '시/군/구', '시군구'],
    region: ['시/도', '시도', '지역'],
    country: ['국가', '나라'],
    phone: ['전화', '전화번호', '연락처', '대표전화', '휴대전화', '휴대폰', 'tel'],
    fax: ['팩스', '팩스번호', 'fax'],
    email: ['이메일', '전자우편', '메일', 'e-mail', 'email'],
    person: ['담당자', '담당자명', '대표자', '성명', '연락담당자'],
    firstName: ['이름'],
    lastName: ['성'],
    title: ['직책', '직위', '직함', '역할'],
  },
  zh: {
    company: ['公司名称', '公司名', '企业名称', '单位名称', '会员单位', '会员名称', '机构名称'],
    website: ['网址', '官网', '官方网站', '公司网址', '网站', '主页'],
    address: ['地址', '公司地址', '联系地址', '办公地址', '注册地址', '通讯地址', '厂址', '所在地'],
    street: ['街道', '街道地址', '详细地址'],
    postalCode: ['邮编', '邮政编码', '邮递区号'],
    city: ['城市', '市', '所在地市'],
    region: ['省份', '省/州', '省州', '省', '州', '地区'],
    country: ['国家', '国家/地区'],
    phone: ['电话', '联系电话', '办公电话', '公司电话', '手机', '移动电话', '总机', '直线', '座机'],
    fax: ['传真', '传真号码', '传真号'],
    email: ['邮箱', '电子邮箱', '邮件', '电子邮件', '联系邮箱'],
    person: ['联系人', '联系人姓名', '业务联系人', '对接人', '负责人', '代表'],
    firstName: ['名'],
    lastName: ['姓'],
    title: ['职务', '职位', '头衔', '岗位', '职称'],
  },
});

/** Technical/CMS column suffixes stripped ONLY on table headers (e.g. "Adresse_Internet", "PLZ_Internet"). */
const TABLE_HEADER_TECH_SUFFIX_RE =
  /(?:[_\s-]+(?:internet|public|web|office|main|primary|company|member|contact|info|details?|data|nr|no|num(?:ber)?|\d+))+$/iu;

/** Labels that are context-sensitive and should not match blindly in unrelated languages. */
const CONTEXT_SENSITIVE_LABELS = new Set([
  'by', // Danish/Norwegian "city", English preposition
  'cp', // Romance postal code vs English "contact person" / company abbreviation
  'c.p.',
  'c.p',
  'cep', // Portuguese postal code vs Turkish mobile phone
  'cap', // Italian postal code vs English capacity/capital
  'c.a.p.',
  'c.a.p',
  'kraj', // Polish country vs Czech/Slovak administrative region
  'unvan', // Turkish company trade name vs job title
  'unvani', // Turkish company trade name / job title
  'stato', // Italian country vs membership status ("Attivo")
  'estado', // Spanish/Portuguese state/region vs status ("Activo")
  'standard', // French switchboard phone vs English/ISO standard
  'il', // Turkish province vs French/Italian pronoun
  'ad', // Turkish first name vs English advertisement
  'nom', // French last name (handled carefully in non-FR)
  'name', // Company vs person depending on context
  'nome', // Italian first name vs Portuguese company/person
  'box', // Swedish PO box column vs generic box
  'kod', // Polish postal code
  'str', // German street abbreviation
  'bp', // French PO box
  'pl', // Finnish PO box
  'ul', // Polish/Czech street abbreviation
  'hp', // Japanese homepage
  'cim', // Hungarian address ("cím")
  'ut', // Hungarian street ("út")
  'web', // Too short for inline colonless matching, safe with colon/header
]);

/** Fold Unicode formatting chars, soft hyphens, non-breaking hyphens, Turkish dotted/dotless I and diacritics. */
export function normalizeDirectoryLabel(raw: string): string {
  if (!raw) return '';
  let s = raw
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .replace(/[\u2010\u2011\u2012\u2013\u2014]/gu, '-')
    .normalize('NFKC')
    .trim();
  // Unwrap bracketed micro-labels such as "[Adresse]" or "[Téléphone]"
  if (s.startsWith('[') && s.endsWith(']') && s.length > 2) {
    s = s.slice(1, -1).trim();
  }
  // Linear O(n) trim of leading/trailing label punctuation (avoids quadratic backtracking on long dash/space runs)
  let trimStart = 0;
  let trimEnd = s.length;
  while (trimStart < trimEnd) {
    const ch = s[trimStart]!;
    if (ch === ':' || ch === '：' || ch === '-' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      trimStart += 1;
    } else {
      break;
    }
  }
  while (trimEnd > trimStart) {
    const ch = s[trimEnd - 1]!;
    if (ch === ':' || ch === '：' || ch === '-' || ch === '.' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      trimEnd -= 1;
    } else {
      break;
    }
  }
  s = s.slice(trimStart, trimEnd).replace(/\s+/gu, ' ').trim();
  if (!s) return '';
  return s
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i')
    .replace(/ß/gu, 'ss')
    .replace(/ø/gu, 'o')
    .replace(/Ø/gu, 'o')
    .replace(/æ/gu, 'ae')
    .replace(/Æ/gu, 'ae')
    .replace(/œ/gu, 'oe')
    .replace(/Œ/gu, 'oe')
    .replace(/ł/gu, 'l')
    .replace(/Ł/gu, 'l')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

const KIND_PRIORITY: readonly DirectoryFieldKind[] = [
  'fax',
  'email',
  'phone',
  'postalCode',
  'street',
  'city',
  'region',
  'country',
  'address',
  'firstName',
  'lastName',
  'title',
  'person',
  'website',
  'company',
];

const EXACT_LABEL_MAP = new Map<string, Set<DirectoryFieldKind>>();
const LABEL_LANGS_MAP = new Map<string, Set<DirectoryLabelLanguage>>();
const INLINE_LABEL_FORMS: Array<{ raw: string; normalized: string; kind: DirectoryFieldKind; langs: Set<DirectoryLabelLanguage> }> = [];

function registerLabel(lang: DirectoryLabelLanguage, kind: DirectoryFieldKind, phrase: string): void {
  const norm = normalizeDirectoryLabel(phrase);
  if (!norm) return;
  let kinds = EXACT_LABEL_MAP.get(norm);
  if (!kinds) {
    kinds = new Set();
    EXACT_LABEL_MAP.set(norm, kinds);
  }
  kinds.add(kind);
  let langs = LABEL_LANGS_MAP.get(norm);
  if (!langs) {
    langs = new Set();
    LABEL_LANGS_MAP.set(norm, langs);
  }
  langs.add(lang);
}

for (const lang of SUPPORTED_LABEL_LANGUAGES) {
  const fields = MULTILINGUAL_DIRECTORY_LABELS[lang];
  for (const kind of KIND_PRIORITY) {
    for (const phrase of fields[kind]) {
      registerLabel(lang, kind, phrase);
    }
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// Build deduplicated inline-scannable label forms (keeping original accented forms + folded forms).
const inlineSeen = new Set<string>();
for (const lang of SUPPORTED_LABEL_LANGUAGES) {
  const fields = MULTILINGUAL_DIRECTORY_LABELS[lang];
  for (const kind of KIND_PRIORITY) {
    if (kind === 'company') continue; // Avoid splitting company-name headers inline by default
    for (const phrase of fields[kind]) {
      const cleaned = phrase.replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').trim();
      const norm = normalizeDirectoryLabel(cleaned);
      if (!norm) continue;
      // Exclude 1-character Latin abbreviations from inline free-text scanning (CJK 1-char labels like 省/市/姓/名 stay only when followed by fullwidth/colon)
      const isLatinShort = /^[a-z.]{1,2}$/u.test(norm) && !['cp', 'uf', 'il', 'by'].includes(norm);
      if (isLatinShort) continue;
      if (['site', 'name', 'ad', 'box', 'kod', 'web', 'mail', 'str', 'bp', 'pl', 'ul', 'hp', '名', '姓', '国', '市', '省', '州', '성'].includes(norm)) {
        continue;
      }
      for (const variant of new Set([cleaned, cleaned.replace(/\.$/u, ''), norm])) {
        if (!variant || variant.length < 2) continue;
        const key = `${variant.toLowerCase()}|${kind}`;
        if (inlineSeen.has(key)) continue;
        inlineSeen.add(key);
        INLINE_LABEL_FORMS.push({
          raw: variant,
          normalized: norm,
          kind,
          langs: LABEL_LANGS_MAP.get(norm) ?? new Set([lang]),
        });
      }
    }
  }
}
// Sort longest first so multi-word labels ("Code postal", "E-Mail-Adresse", "Imię i nazwisko") match before substrings
INLINE_LABEL_FORMS.sort((a, b) => b.raw.length - a.raw.length);

const INLINE_LABEL_ALTERNATION = INLINE_LABEL_FORMS.map((f) => escapeRegex(f.raw)).join('|');
// Matches a known label followed immediately by ":" or "：" (with optional trailing dot and bounded horizontal spaces).
// Boundary check is enforced programmatically on match index so we support both whitespace-delimited
// ("Regione: Piemonte Provincia: TO") and camel/adjacent DOM concatenations ("PiemonteProvincia: TOCittà: Torino").
const INLINE_LABEL_SCAN_RE = new RegExp(`(${INLINE_LABEL_ALTERNATION})\\.?[ \\t]{0,8}[:：]`, 'giu');

export interface ClassifyDirectoryLabelOptions {
  readonly tableHeader?: boolean;
  readonly allowNordicBy?: boolean;
  readonly allowRomanceCp?: boolean;
  readonly allowItalianNameParts?: boolean;
  readonly pageLangHint?: string;
  readonly pageTldCountryHint?: string;
  readonly valueHint?: string;
}

const CP_VALUE_SHAPE_RE = /^(?:[A-Z]{1,2}-)?\d{4,6}(?:-\d{3,4})?$/iu;
const BR_CEP_VALUE_RE = /^\d{2}\.?\d{3}-\d{3}\b/u;
const STATUS_NON_GEO_VALUE_RE =
  /^(?:active|inactive|activo|activa|inactivo|inactiva|ativo|inativo|attivo|inattivo|pending|pendiente|suspended|suspendido|sospeso|open|closed|abierto|cerrado|aperto|chiuso|approved|valid|enabled|disabled|ordinario|effettivo|associato|socio|member|regular|full|verified)$/iu;
const TR_COMPANY_TRADE_NAME_RE =
  /\b(?:a\.?\s?ş\.?|ltd\.?|şti\.?|sti\.?|san\.?|sanayi|tic\.?|ticaret|holding|grup|group|mühendislik|muhendislik|inşaat|insaat|enerji|makin[ae]|otomasyon|elektronik|teknoloji|endüstri|endustri|ithalat|ihracat|pazarlama|anonim|limited)\b/iu;

function langPrefix(pageLangHint?: string): string {
  return (pageLangHint ?? '').trim().toLowerCase().split(/[-_]/u)[0] ?? '';
}

function isContextAllowed(norm: string, kind: DirectoryFieldKind, opts?: ClassifyDirectoryLabelOptions): boolean {
  if (!CONTEXT_SENSITIVE_LABELS.has(norm)) return true;
  const lang = langPrefix(opts?.pageLangHint);
  const tld = (opts?.pageTldCountryHint ?? '').toUpperCase();

  if (norm === 'by') {
    return Boolean(opts?.allowNordicBy || lang === 'da' || lang === 'no' || lang === 'nb' || lang === 'nn' || tld === 'DK' || tld === 'NO');
  }
  if (norm === 'cp' || norm === 'c.p.' || norm === 'c.p') {
    const allowedCtx = Boolean(
      opts?.allowRomanceCp ||
      opts?.tableHeader ||
      ['es', 'fr', 'it', 'pt'].includes(lang) ||
      ['ES', 'FR', 'IT', 'PT', 'MX', 'AR', 'BE', 'CH'].includes(tld),
    );
    if (!allowedCtx) return false;
    if (opts?.valueHint !== undefined) {
      return CP_VALUE_SHAPE_RE.test(opts.valueHint.trim());
    }
    return true;
  }
  if (norm === 'cep') {
    if (lang === 'pt' || tld === 'BR' || tld === 'PT') {
      return kind === 'postalCode';
    }
    if (lang === 'tr' || tld === 'TR') {
      return kind === 'phone';
    }
    if (opts?.valueHint !== undefined && BR_CEP_VALUE_RE.test(opts.valueHint.trim())) {
      return kind === 'postalCode';
    }
    return false;
  }
  if (norm === 'cap' || norm === 'c.a.p.' || norm === 'c.a.p') {
    return kind === 'postalCode' && (lang === 'it' || tld === 'IT');
  }
  if (norm === 'kraj') {
    if (lang === 'pl' || tld === 'PL') return kind === 'country';
    if (lang === 'cs' || lang === 'sk' || tld === 'CZ' || tld === 'SK') return kind === 'region';
    return false;
  }
  if (norm === 'unvan' || norm === 'unvani') {
    if (lang !== 'tr' && tld !== 'TR') return false;
    if (opts?.tableHeader) {
      return norm === 'unvan' ? kind === 'company' : kind === 'title';
    }
    if (opts?.valueHint !== undefined) {
      const val = opts.valueHint.trim();
      const looksCompany = val.length > 48 || TR_COMPANY_TRADE_NAME_RE.test(val);
      return looksCompany ? kind === 'company' : kind === 'title';
    }
    return norm === 'unvan' ? kind === 'company' : kind === 'title';
  }
  if (norm === 'stato') {
    if (kind !== 'country' || (lang !== 'it' && tld !== 'IT')) return false;
    if (opts?.valueHint !== undefined && STATUS_NON_GEO_VALUE_RE.test(opts.valueHint.trim())) return false;
    return true;
  }
  if (norm === 'estado') {
    const isIberianOrLatam =
      lang === 'es' || lang === 'pt' || ['ES', 'BR', 'PT', 'MX', 'AR', 'CO', 'CL', 'PE', 'UY'].includes(tld);
    if (kind !== 'region' || !isIberianOrLatam) return false;
    if (opts?.valueHint !== undefined && STATUS_NON_GEO_VALUE_RE.test(opts.valueHint.trim())) return false;
    return true;
  }
  if (norm === 'standard') {
    return kind === 'phone' && (lang === 'fr' || tld === 'FR' || tld === 'BE' || tld === 'CH');
  }
  if (norm === 'il') {
    return lang === 'tr' || tld === 'TR';
  }
  if (norm === 'ad') {
    return lang === 'tr' || tld === 'TR';
  }
  if (norm === 'box') {
    return Boolean(opts?.tableHeader || lang === 'sv' || lang === 'en' || tld === 'SE');
  }
  if (norm === 'kod') {
    return Boolean(opts?.tableHeader && (lang === 'pl' || tld === 'PL'));
  }
  if (norm === 'nom') {
    return lang === 'fr' || tld === 'FR' || tld === 'BE' || tld === 'CH' || tld === 'CA';
  }
  if (norm === 'nome') {
    return Boolean(opts?.allowItalianNameParts || lang === 'it' || tld === 'IT');
  }
  if (norm === 'name') {
    return kind === 'company' ? Boolean(opts?.tableHeader) : false;
  }
  if (norm === 'str') {
    return Boolean(opts?.tableHeader || lang === 'de' || tld === 'DE' || tld === 'AT' || tld === 'CH');
  }
  if (norm === 'bp') {
    return lang === 'fr' || tld === 'FR';
  }
  if (norm === 'pl') {
    return lang === 'fi' || tld === 'FI';
  }
  if (norm === 'ul') {
    return lang === 'pl' || lang === 'cs' || tld === 'PL' || tld === 'CZ';
  }
  if (norm === 'hp') {
    return lang === 'ja' || tld === 'JP';
  }
  if (norm === 'cim' || norm === 'ut') {
    return lang === 'hu' || tld === 'HU';
  }
  if (norm === 'web') {
    return true;
  }
  return true;
}

const CLASSIFY_LABEL_CACHE = new Map<string, DirectoryFieldKind | undefined>();
const CLASSIFY_LABEL_CACHE_MAX = 4096;

/** Classify a standalone field label or table header into a canonical DirectoryFieldKind. */
export function classifyDirectoryLabel(
  raw: string,
  opts?: ClassifyDirectoryLabelOptions,
): DirectoryFieldKind | undefined {
  if (!raw || raw.length > 80) return undefined;
  const canCache = opts?.valueHint === undefined;
  const cacheKey = canCache
    ? `${raw}\0${opts?.tableHeader ? 1 : 0}${opts?.allowNordicBy ? 1 : 0}${opts?.allowRomanceCp ? 1 : 0}${opts?.allowItalianNameParts ? 1 : 0}\0${opts?.pageLangHint ?? ''}\0${opts?.pageTldCountryHint ?? ''}`
    : '';
  if (canCache && CLASSIFY_LABEL_CACHE.has(cacheKey)) return CLASSIFY_LABEL_CACHE.get(cacheKey);
  const remember = (val: DirectoryFieldKind | undefined) => {
    if (canCache) {
      if (CLASSIFY_LABEL_CACHE.size >= CLASSIFY_LABEL_CACHE_MAX) CLASSIFY_LABEL_CACHE.clear();
      CLASSIFY_LABEL_CACHE.set(cacheKey, val);
    }
    return val;
  };
  const norm = normalizeDirectoryLabel(raw);
  if (!norm) return remember(undefined);

  const lookup = (candidate: string): DirectoryFieldKind | undefined => {
    const kinds = EXACT_LABEL_MAP.get(candidate);
    if (!kinds) return undefined;
    for (const kind of KIND_PRIORITY) {
      if (kinds.has(kind) && isContextAllowed(candidate, kind, opts)) {
        return kind;
      }
    }
    return undefined;
  };

  const direct = lookup(norm);
  if (direct) return remember(direct);

  // On table headers, handle technical suffixes ("Adresse_Internet", "PLZ_Internet", "Tel_Internet", "Fax_Internet")
  // and underscore-separated headers ("street_address", "postal_code").
  if (opts?.tableHeader) {
    const spaced = norm.replace(/_/gu, ' ').replace(/\s+/gu, ' ').trim();
    if (spaced !== norm) {
      const bySpaced = lookup(spaced);
      if (bySpaced) return remember(bySpaced);
    }
    const stripped = spaced.replace(TABLE_HEADER_TECH_SUFFIX_RE, '').trim();
    if (stripped && stripped !== spaced) {
      // Never classify a fax header as phone even after suffix stripping
      const byStripped = lookup(stripped);
      if (byStripped) return remember(byStripped);
    }
  }
  return remember(undefined);
}

export function isMultilingualFaxLabel(raw: string, tableHeader = false): boolean {
  return classifyDirectoryLabel(raw, { tableHeader }) === 'fax';
}

export function isMultilingualWebsiteLabel(raw: string, tableHeader = false): boolean {
  const norm = normalizeDirectoryLabel(raw);
  if (!norm) return false;
  if (classifyDirectoryLabel(raw, { tableHeader }) === 'website') return true;
  if (tableHeader) {
    const parts = raw
      .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
      .split(/[\n/,&|]+/u)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2 && parts.length <= 3 && parts.some((p) => classifyDirectoryLabel(p, { tableHeader: true }) === 'website')) {
      return true;
    }
    const spaceParts = norm.split(/\s+/u).filter(Boolean);
    if (
      spaceParts.length === 2 &&
      spaceParts.some((p) => classifyDirectoryLabel(p, { tableHeader: true }) === 'website') &&
      spaceParts.every((p) => Boolean(classifyDirectoryLabel(p, { tableHeader: true })))
    ) {
      return true;
    }
  }
  return /^(?:(?:gehe\s+)?zur\s+(?:\d+\.?\s+)?(?:web(?:site|seite)|homepage)|(?:go\s+to|visit|view|open)\s+(?:our\s+|the\s+)?(?:web\s*site|homepage|site)|(?:ver|visitar|acessar|abrir|ir\s+a(?:o|\s+la)?)\s+(?:o\s+|el\s+)?(?:sit(?:e|io(?:\s+web)?)|web|p[áa]gina(?:\s+web)?)|(?:voir|visiter|aller\s+sur|acc[ée]der\s+au)\s+(?:le\s+)?site(?:\s+(?:web|internet))?|(?:vai\s+al|visita\s+(?:il\s+)?|vedi\s+(?:il\s+)?)sito(?:\s+web)?|(?:bezoek|ga\s+naar)\s+(?:de\s+)?website|(?:g[åa]\s+till?|bes[øö]g|bes[øö]k|se)\s+(?:webb?plats(?:en)?|hemsida(?:n)?|hjemmeside(?:n)?|nettside(?:n)?)|(?:zobacz|odwied[źz]|przejd[źz]\s+do)\s+(?:stron[ęe](?:\s+(?:www|internetow[ąa]))?|witryn[ęe])|(?:siirry|katso)\s+(?:verkkosivu(?:ille|t)?|kotisivu(?:ille|t)?)|(?:p[řr]ej[íi]t\s+na|nav[šs]t[íi]vit)\s+(?:web(?:ov[ée]\s+str[áa]nky)?)|(?:ugr[áa]s\s+a\s+)?(?:weboldal(?:ra)?|honlap(?:ra)?))$/u.test(norm);
}

export function isMultilingualCompanyHeader(raw: string): boolean {
  const norm = normalizeDirectoryLabel(raw);
  if (!norm) return false;
  if (norm === 'name' || norm === 'namn' || norm === 'navn' || norm === 'naam' || norm === 'nimi' || norm === 'firma') {
    return true;
  }
  return classifyDirectoryLabel(raw, { tableHeader: true }) === 'company';
}

export interface InlineLabeledField {
  readonly kind: DirectoryFieldKind;
  readonly label: string;
  readonly value: string;
}

export interface InlineFieldSplitOptions {
  readonly allowNordicBy?: boolean;
  readonly allowRomanceCp?: boolean;
  readonly allowItalianNameParts?: boolean;
  readonly pageLangHint?: string;
  readonly pageTldCountryHint?: string;
}

const INLINE_ADDR_UNAMBIGUOUS_POSTAL_RE =
  /(?:(?:^|,\s*)[\p{L}][\p{L}\s.'-]{1,40},?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?(?:\s*,?\s*(?:USA?|United\s+States))?$|\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ]\s?\d[ABCEGHJ-NPRSTVWXYZ]\d\b|\b(?:GIR\s*0AA|(?:[A-PR-UWYZ]\d\d?|[A-PR-UWYZ][A-HK-Y]\d\d?|[A-PR-UWYZ]\d[A-HJKPSTUW]|[A-PR-UWYZ][A-HK-Y]\d[ABEHMNPRVWXY])\s*\d[ABD-HJLNP-UW-Z]{2})\b|(?:^|,\s*)[\p{L}][\p{L}\s.'-]{1,40},?\s+(?:NSW|VIC|QLD|SA|WA|TAS|ACT|NT)\s+\d{4}(?:\s*,?\s*Australia)?$|^(?:(?:[A-Z]{1,2}-(?:\d{4,5})|[1-9]\d{3}\s?[A-Z]{2}|\d{2}-\d{3}|\d{4}-\d{3}|\d{3}\s\d{2})\s+\p{Lu}[\p{L}\s.'’()-]{1,45})$)/u;
const INLINE_ADDR_BARE_EU_POSTAL_RE = /^\d{4,5}\s+\p{Lu}[\p{L}\s.'’()-]{1,45}$/u;
const INLINE_ADDR_EN_STREET_LINE_RE =
  /(?:^\d{4,5}\s+(?:N|S|E|W|NE|NW|SE|SW)\.?\s+|\b(?:st\.?|street|rd\.?|road|ave\.?|avenue|dr\.?|drive|ct\.?|court|blvd\.?|boulevard|ln\.?|lane|way|pkwy\.?|parkway|pl\.?|place|cir\.?|circle|hwy\.?|highway|trl\.?|trail|ter\.?|terrace|loop|ste\.?|suite|unit|bldg\.?|floor|box)\b)/iu;

function isInlineAddressTerminalPostalLine(line: string): boolean {
  if (INLINE_ADDR_UNAMBIGUOUS_POSTAL_RE.test(line)) return true;
  if (INLINE_ADDR_BARE_EU_POSTAL_RE.test(line) && !INLINE_ADDR_EN_STREET_LINE_RE.test(line)) return true;
  return false;
}

function isStandaloneAddressCountryLine(line: string): boolean {
  if (!line || line.length > 32 || /\d|:/u.test(line)) return false;
  if (/^(?:usa|u\.?s\.?a\.?|united\s+states(?:\s+of\s+america)?|u\.?k\.?|united\s+kingdom|great\s+britain|ireland|netherlands|the\s+netherlands|t[üu]rkiye|turkey)$/iu.test(line)) {
    return true;
  }
  return Boolean(normalizeCountryValue(line));
}

function isInlineAddressNonAddressLine(line: string): boolean {
  if (/^\+?\(?[\d\s().-]{7,}$/u.test(line)) return true;
  if (/^[A-Za-z][A-Za-z\s]{1,20}:\s+\S/u.test(line)) return true;
  return false;
}

/**
 * Split a line or compact text block containing one or more multilingual "Label: Value" pairs,
 * including both whitespace/separator-delimited pairs and adjacent DOM concatenations such as
 * "Regione: PiemonteProvincia: TOCittà: TorinoCAP: 10121 Indirizzo: Via Donati, 14".
 */
export function splitInlineMultilingualFields(
  text: string,
  opts?: InlineFieldSplitOptions,
): InlineLabeledField[] {
  if (!text || text.length > 2000) return [];
  const cleaned = text
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .replace(/[\u2010\u2011]/gu, '-')
    .replace(/\r\n?/gu, '\n');

  const hits: Array<{ start: number; valueStart: number; label: string; kind: DirectoryFieldKind }> = [];
  INLINE_LABEL_SCAN_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = INLINE_LABEL_SCAN_RE.exec(cleaned)) !== null) {
    const matchStart = m.index;
    const rawLabel = m[1]!;
    const fullMatch = m[0]!;
    const valueStart = matchStart + fullMatch.length;

    // Reject URL schemes ("http:", "https:", "mailto:", "tel:")
    const afterColon = cleaned.slice(valueStart, valueStart + 3);
    if (afterColon.startsWith('//')) continue;

    // Boundary check before the label:
    // Allow start-of-string, whitespace, punctuation/separators, CJK/non-Latin boundary,
    // an adjacent lowercase/digit followed by an uppercase label start ("PiemonteProvincia:", "10121Indirizzo:"),
    // an adjacent uppercase followed by a Title-Case label ("TOCittà:", "TVCittà:"),
    // or a standalone uppercase token followed by an ALL-CAPS acronym label ("Pio XCAP:").
    if (matchStart > 0) {
      const prevChar = cleaned[matchStart - 1]!;
      const firstLabelChar = rawLabel[0]!;
      const isDelimiter = /[\s,;|•·/\n()[\]{}–—-]/u.test(prevChar);
      const isCjkOrSymbol = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(firstLabelChar);
      const isCamelJoin = /[\p{Ll}\p{Nd}]/u.test(prevChar) && /\p{Lu}/u.test(firstLabelChar);
      const isUpperToTitleLabel = /\p{Lu}/u.test(prevChar) && /^\p{Lu}\p{Ll}/u.test(rawLabel);
      const isWordToAcronymLabel =
        /\p{Lu}/u.test(prevChar) &&
        rawLabel.length >= 3 &&
        rawLabel === rawLabel.toUpperCase() &&
        /^\p{Lu}+$/u.test(rawLabel) &&
        (matchStart < 2 || !/\p{Lu}/u.test(cleaned[matchStart - 2]!));
      if (!isDelimiter && !isCjkOrSymbol && !isCamelJoin && !isUpperToTitleLabel && !isWordToAcronymLabel) continue;
    }

    const kind = classifyDirectoryLabel(rawLabel, {
      allowNordicBy: opts?.allowNordicBy,
      allowRomanceCp: opts?.allowRomanceCp,
      allowItalianNameParts: opts?.allowItalianNameParts,
      pageLangHint: opts?.pageLangHint,
      pageTldCountryHint: opts?.pageTldCountryHint,
    });
    if (!kind) continue;

    hits.push({ start: matchStart, valueStart, label: rawLabel.trim(), kind });
    if (hits.length >= 32) break;
  }

  if (hits.length === 0) return [];

  const fields: InlineLabeledField[] = [];
  for (let i = 0; i < hits.length; i += 1) {
    const cur = hits[i]!;
    const nextStart = i + 1 < hits.length ? hits[i + 1]!.start : cleaned.length;
    let rawVal = cleaned.slice(cur.valueStart, nextStart);
    // Keep same-line values from bleeding across hard newlines into unrelated subsequent lines
    // (e.g. "<p>Stato: Attivo</p>\n<p>Socio: Ordinario</p>"). If the value starts on the next line, take that single line.
    rawVal = rawVal.replace(/^[ \t\-–—]+/u, '');
    if (rawVal.startsWith('\n')) {
      rawVal = rawVal.replace(/^\n+/u, '');
    }
    if (cur.kind === 'address') {
      // Preserve multi-line address values (e.g. "Address:\nP.O. Box 699\nKingston, NH 03848") up to the next field label,
      // stopping cleanly after a terminal postal-code line unless followed by a standalone country name.
      const addrLines: string[] = [];
      let seenTerminalPostal = false;
      for (const lineRaw of rawVal.split('\n')) {
        const line = lineRaw
          .replace(/^[\s\-–—]+/u, '')
          .replace(/[\s;|•·]+$/u, '')
          .replace(/[ \t]+/gu, ' ')
          .trim();
        if (!line) {
          if (addrLines.length > 0) break;
          continue;
        }
        if (addrLines.length > 0 && (line.length > 100 || /@|https?:\/\/|www\./iu.test(line) || isInlineAddressNonAddressLine(line))) {
          break;
        }
        if (seenTerminalPostal) {
          if (isStandaloneAddressCountryLine(line)) {
            addrLines.push(line);
          }
          break;
        }
        addrLines.push(line);
        if (isInlineAddressTerminalPostalLine(line)) {
          seenTerminalPostal = true;
        }
        if (addrLines.length >= 4) break;
      }
      rawVal = addrLines.join('\n');
    } else {
      const nlIdx = rawVal.indexOf('\n');
      if (nlIdx >= 0) {
        rawVal = rawVal.slice(0, nlIdx);
      }
      rawVal = rawVal
        .replace(/^[\s\-–—]+/u, '')
        .replace(/[\s;|•·]+$/u, '')
        .replace(/\s+/gu, ' ')
        .trim();
    }
    if (!rawVal) continue;
    // Re-evaluate context-sensitive labels (e.g. CP, CEP, Ünvan, Stato, Estado) using the extracted value shape.
    let finalKind: DirectoryFieldKind | undefined = cur.kind;
    const normLabel = normalizeDirectoryLabel(cur.label);
    if (CONTEXT_SENSITIVE_LABELS.has(normLabel)) {
      finalKind = classifyDirectoryLabel(cur.label, {
        allowNordicBy: opts?.allowNordicBy,
        allowRomanceCp: opts?.allowRomanceCp,
        allowItalianNameParts: opts?.allowItalianNameParts,
        pageLangHint: opts?.pageLangHint,
        pageTldCountryHint: opts?.pageTldCountryHint,
        valueHint: rawVal,
      });
    }
    if (!finalKind) continue;
    fields.push({ kind: finalKind, label: cur.label, value: rawVal });
  }
  return fields;
}

/** Check whether a table cell's text represents a known directory column header (including combined headers like "e-mail / web" or "PLZ / Ort"). */
export function isKnownDirectoryColumnHeader(raw: string): boolean {
  const cleaned = raw.replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim();
  if (!cleaned || cleaned.length > 48) return false;
  if (isMultilingualCompanyHeader(cleaned) || classifyDirectoryLabel(cleaned, { tableHeader: true, allowNordicBy: true, allowRomanceCp: true })) {
    return true;
  }
  const parts = raw
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .split(/[\n/,&|]+/u)
    .map((p) => p.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  if (parts.length >= 2 && parts.length <= 3) {
    return parts.every((p) =>
      Boolean(
        isMultilingualCompanyHeader(p) ||
          classifyDirectoryLabel(p, { tableHeader: true, allowNordicBy: true, allowRomanceCp: true }),
      ),
    );
  }
  return false;
}

function cellHeaderText(cell: Element): string {
  if (!cell.firstElementChild) return (cell.textContent ?? '').replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').trim();
  const parts: string[] = [];
  const walk = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) parts.push(c.nodeValue ?? '');
      else if (c.nodeType === 1) {
        const el = c as Element;
        if (el.localName === 'br' || el.localName === 'p' || el.localName === 'div') parts.push('\n');
        walk(el);
        if (el.localName === 'p' || el.localName === 'div') parts.push('\n');
      }
    }
  };
  walk(cell);
  return parts.join('').replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').trim();
}

/** Detect whether a `<tr>` is a header row, including legacy HTML tables whose first row uses `<td>` cells for column headers. */
export function isDirectoryTableHeaderRow(tr: Element): boolean {
  if (tr.localName !== 'tr') return false;
  const cells = [...tr.children].filter((c) => c.localName === 'td' || c.localName === 'th');
  if (cells.length === 0) return false;
  if (!cells.some((c) => c.localName === 'td') && cells.some((c) => c.localName === 'th')) return true;
  // Must be the first row of its thead/tbody/table and the table must have >= 2 subsequent data rows
  const parent = tr.parentElement;
  if (!parent) return false;
  const table = tr.closest('table');
  if (!table) return false;
  if (parent.localName === 'tbody' && table.querySelector('thead tr')) return false;
  const siblingRows = [...parent.children].filter((c) => c.localName === 'tr');
  if (siblingRows[0] !== tr) return false;
  const totalTableRows = parent.localName === 'thead' ? table.querySelectorAll('tr').length : siblingRows.length;
  if (totalTableRows < 3) return false;
  if (cells.length < 2) return false;
  let nonEmpty = 0;
  let matched = 0;
  for (const cell of cells) {
    if (cell.querySelector('a[href]')) return false;
    const txt = cellHeaderText(cell);
    if (!txt) continue;
    nonEmpty += 1;
    if (txt.length > 48 || /@|\d{4,}/u.test(txt)) return false;
    if (isKnownDirectoryColumnHeader(txt)) matched += 1;
  }
  return nonEmpty >= 2 && matched >= 2 && matched >= Math.ceil(nonEmpty * 0.5);
}

/** Return the header cells (`<th>` or `<td>`-header first row) of a directory table, or empty if none / colspan. */
export function getDirectoryTableHeaderCells(table: Element): Element[] {
  const thead = table.querySelector('thead');
  const thEls = thead
    ? [...thead.querySelectorAll('tr:first-child > th, tr:first-child > td')].filter((h) => h.localName === 'th')
    : [...table.querySelectorAll('tr:first-child > th')];
  if (thEls.length > 0) {
    return thEls.some((h) => Number(h.getAttribute('colspan') || 1) > 1) ? [] : thEls;
  }
  const firstRow = table.querySelector('tr');
  if (firstRow && isDirectoryTableHeaderRow(firstRow)) {
    const cells = [...firstRow.children].filter((c) => c.localName === 'td' || c.localName === 'th');
    return cells.some((h) => Number(h.getAttribute('colspan') || 1) > 1) ? [] : cells;
  }
  return [];
}
