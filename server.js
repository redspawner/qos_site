require('dotenv').config();
const express = require('express');
const path = require('path');
const net = require('net');
const fs = require('fs');

// As bibliotecas da Google só são carregadas quando são precisas pela primeira vez
// (ver "googleAuth" mais abaixo). Antes usava-se o pacote "googleapis" completo, que
// demorava vários segundos a carregar cada vez que o servidor arrancava; agora usam-se
// apenas os dois módulos necessários (Sheets e Gmail), que carregam em milésimos de segundo.

const app = express();

// --- RAILWAY: IP do visitante ---
// O Railway escreve o IP do visitante no cabeçalho X-Real-IP e substitui o que o visitante lá
// tenha posto. É esse que se usa (ver getIp). O X-Forwarded-For não serve: o último endereço
// público é o de um intermediário do Railway (152.233.x.x e outros), partilhado por muita gente.
// Se um dia o Cloudflare passar a reencaminhar o tráfego (nuvem laranja), é preciso rever isto.
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal', '100.64.0.0/10']);
app.disable('x-powered-by');

const PORT = process.env.PORT || 8080;
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;

// Memórias temporárias (Limpas automaticamente)
const mensagensRecentes = new Set();
const hitCounter = new Map(); // Para o limite de velocidade (Tática 1)

// Limpeza periódica do contador de visitas, para a memória não crescer para sempre
setInterval(() => {
    const limite = Date.now() - 10000;
    for (const [ip, hits] of hitCounter) {
        if (!hits.some(timestamp => timestamp > limite)) hitCounter.delete(ip);
    }
}, 60000).unref();

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Pequenos cabeçalhos de segurança em todas as respostas
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

// --- CONFIGURAÇÃO GOOGLE AUTH ---
let googleAuth = null;

function getGoogleAuth() {
    if (!googleAuth) {
        const { auth } = require('@googleapis/sheets');
        googleAuth = new auth.OAuth2(
            process.env.OAUTH_CLIENT_ID,
            process.env.OAUTH_CLIENT_SECRET,
            "https://developers.google.com/oauthplayground"
        );
        googleAuth.setCredentials({ refresh_token: process.env.OAUTH_REFRESH_TOKEN });
    }
    return googleAuth;
}

// --- TEXTO VINDO DE FORA -> FOLHA DE CÁLCULO ---
// A folha interpreta o que recebe como se fosse escrito à mão (é isso que faz as datas e as
// quantidades funcionarem). Mas assim, uma mensagem começada por "=" seria executada como fórmula.
// O apóstrofo inicial diz à folha "isto é só texto" e não aparece na célula.
// Usar em TUDO o que vem do visitante (formulários, navegador, página de origem...).
// Texto começado por uma letra nunca é fórmula, por isso fica como está.
function textoSeguro(valor) {
    const texto = String(valor ?? '');
    return texto === '' || /^\p{L}/u.test(texto) ? texto : `'${texto}`;
}

async function appendToSheet(sheetName, values) {
    try {
        const { sheets: googleSheets } = require('@googleapis/sheets');
        const sheets = googleSheets({ version: 'v4', auth: getGoogleAuth() });
        await sheets.spreadsheets.values.append({
            spreadsheetId: SPREADSHEET_ID,
            range: `${sheetName}!A:Z`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [values] },
        });
    } catch (err) {
        console.error(`Erro Sheets (${sheetName}):`, err.message);
        throw err; // Propaga o erro para que as rotas saibam se a gravação falhou
    }
}

// IP do visitante (ver "RAILWAY" acima)
function getIp(req) {
    const real = String(req.headers['x-real-ip'] || '').trim();
    if (net.isIP(real)) return real;
    return req.ip || req.socket.remoteAddress || 'Desconhecido'; // fora do Railway (testes locais)
}

// Data e hora de Lisboa, no formato usado nas folhas de cálculo
function dataHoraLisboa() {
    const now = new Date();
    return {
        data: now.toLocaleDateString('pt-PT', { timeZone: 'Europe/Lisbon' }),
        hora: now.toLocaleTimeString('pt-PT', { timeZone: 'Europe/Lisbon' }),
    };
}

// Evita que texto vindo de fora seja interpretado como HTML
function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- FUNÇÃO EXTRATORA COM DUPLA PROTEÇÃO ANTI-BOT ---
async function registarVisita(req, acao) {
    try {
        const ip = getIp(req);
        const userAgent = req.headers['user-agent'] || 'Desconhecido';

        // 1. Bloqueio por palavras-chave (Opção 1)
        const isBot = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|preview|link|fetch/i.test(userAgent);
        if (isBot) return;

        // 2. Limite de velocidade por IP (Tática 1 - Máx 6 cliques/10seg)
        const nowMs = Date.now();
        const userHits = hitCounter.get(ip) || [];
        const recentHits = userHits.filter(timestamp => nowMs - timestamp < 10000);

        if (recentHits.length > 6) {
            console.log(`[BOT DETECTADO POR VELOCIDADE] IP: ${ip}`);
            return;
        }

        recentHits.push(nowMs);
        hitCounter.set(ip, recentHits);

        // Se passar os testes, prepara os dados
        const { data, hora } = dataHoraLisboa();
        const acceptLang = req.headers['accept-language'] || '';
        const idioma = acceptLang ? acceptLang.split(',')[0] : 'Desconhecido';
        const referer = req.headers['referer'] || req.headers['referrer'] || 'Acesso Direto';

        // Grava em segundo plano
        appendToSheet('Estatisticas', [data, hora, textoSeguro(acao), textoSeguro(ip), textoSeguro(idioma), textoSeguro(userAgent), textoSeguro(referer)]).catch(() => {});
    } catch (err) {
        console.error('Erro ao registar visita:', err.message);
    }
}

// --- FICHEIROS DO SITE (CACHE) ---
// As páginas HTML são sempre confirmadas com o servidor, para que uma alteração apareça logo.
// O CSS e o JS ficam 5 minutos no navegador e depois são atualizados em segundo plano.
// Imagens, vídeo e tipos de letra ficam guardados 30 dias no navegador do visitante:
// é isto que torna a segunda página (e as visitas seguintes) quase instantânea.
// NOTA: ao trocar uma imagem, dê-lhe um nome novo; com o mesmo nome, quem já visitou
// o site pode continuar a ver a antiga durante 30 dias.
const UM_DIA = 24 * 60 * 60;

function cacheHeaders(res, filePath) {
    const ext = path.extname(filePath).toLowerCase();
    // Os vídeos têm de ser anunciados como "video/mp4" para tocarem em todos os navegadores (ex.: Safari)
    if (ext === '.mp4') res.setHeader('Content-Type', 'video/mp4');
    if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
    } else if (ext === '.css' || ext === '.js') {
        res.setHeader('Cache-Control', `public, max-age=300, stale-while-revalidate=${7 * UM_DIA}`);
    } else {
        res.setHeader('Cache-Control', `public, max-age=${30 * UM_DIA}`);
    }
}

const staticOptions = { setHeaders: cacheHeaders };

function enviarPagina(res, filePath) {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(filePath);
}

// --- ROTAS DE PÁGINAS PRINCIPAIS ---
app.get('/qr', (req, res) => {
    registarVisita(req, 'SCAN QR');
    const qrPath = path.join(__dirname, 'qr.html');
    fs.existsSync(qrPath) ? enviarPagina(res, qrPath) : res.redirect('/pt.html');
});

// O endereço principal abre na língua do visitante: quem tem o navegador em inglês vai para /eng, em francês
// para /fr. Quem tem outra língua (alemão, neerlandês...) vai para /eng. Sem indicação (ex.: Google), fica em português.
// Não usa cookies: os botões "PT" do site apontam para /pt.html, que abre sempre em português.
app.get('/', (req, res) => {
    res.vary('Accept-Language');
    if (req.headers['accept-language']) {
        const lingua = req.acceptsLanguages('pt', 'en', 'fr') || 'en';
        if (lingua !== 'pt') {
            const pergunta = req.originalUrl.indexOf('?');
            res.setHeader('Cache-Control', 'no-cache');
            // A visita é registada quando a página de destino abre (assim não conta duas vezes)
            return res.redirect(302, (lingua === 'fr' ? '/fr' : '/eng') + (pergunta === -1 ? '' : req.originalUrl.slice(pergunta)));
        }
    }
    registarVisita(req, 'VISITA HOME');
    enviarPagina(res, path.join(__dirname, 'pt.html'));
});

app.get('/pt.html', (req, res) => {
    registarVisita(req, 'VISITA (PT)');
    enviarPagina(res, path.join(__dirname, 'pt.html'));
});

app.get('/fr.html', (req, res) => {
    registarVisita(req, 'VISITA (FR)');
    enviarPagina(res, path.join(__dirname, 'fr.html'));
});

app.get('/eng.html', (req, res) => {
    registarVisita(req, 'VISITA (ENG)');
    enviarPagina(res, path.join(__dirname, 'eng.html'));
});

// --- GOOGLE: robots.txt E sitemap.xml ---
// O mapa do site é feito a partir das próprias páginas quando o servidor arranca, por isso uma
// página nova entra sozinha. Entram as que têm <link rel="canonical"> e não têm "noindex";
// as privadas (stock, tp, tpp) e as de passagem ficam de fora.
const ENDERECO_SITE = 'https://quintaouteirodaserva.com';

function criarSitemap() {
    const entradas = [];
    for (const pasta of ['', 'pt', 'eng', 'fr']) {
        for (const ficheiro of fs.readdirSync(path.join(__dirname, pasta)).sort()) {
            if (!ficheiro.endsWith('.html')) continue;
            const html = fs.readFileSync(path.join(__dirname, pasta, ficheiro), 'utf8');
            const canonical = html.match(/<link rel="canonical" href="([^"]+)">/);
            if (!canonical || /name="robots" content="[^"]*noindex/.test(html)) continue;
            const linguas = [...html.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g)]
                .map(m => `    <xhtml:link rel="alternate" hreflang="${m[1]}" href="${m[2]}"/>\n`).join('');
            entradas.push(`  <url>\n    <loc>${canonical[1]}</loc>\n${linguas}  </url>\n`);
        }
    }
    return '<?xml version="1.0" encoding="UTF-8"?>\n'
        + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n'
        + entradas.join('') + '</urlset>\n';
}

let sitemap = '';
try {
    sitemap = criarSitemap();
} catch (err) {
    console.error('Erro a criar o sitemap:', err.message); // o site funciona na mesma sem ele
}

app.get('/sitemap.xml', (req, res, next) => sitemap ? res.type('application/xml').send(sitemap) : next());

// As páginas privadas não são mencionadas aqui de propósito: este ficheiro é público.
app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send(`User-agent: *\nAllow: /\n\nSitemap: ${ENDERECO_SITE}/sitemap.xml\n`);
});

app.get('/favicon.ico', (req, res) => res.redirect(301, '/images/favicon.png'));

app.use('/assets', express.static(path.join(__dirname, 'assets'), staticOptions));
app.use('/images', express.static(path.join(__dirname, 'images'), staticOptions));

// --- ADICIONADO: ROTAS "ESPIÃS" PARA AS PASTAS ---
// Registam a visita no Excel e passam o controlo (next) para o express.static tratar dos ficheiros
app.get('/pt/', (req, res, next) => { registarVisita(req, 'VISITA PASTA (/pt/)'); next(); });
app.get('/fr/', (req, res, next) => { registarVisita(req, 'VISITA PASTA (/fr/)'); next(); });
app.get('/eng/', (req, res, next) => { registarVisita(req, 'VISITA PASTA (/eng/)'); next(); });

// As pastas das três línguas são servidas diretamente.
// (Antes servia-se a pasta inteira do projeto, o que deixava qualquer pessoa descarregar
// o próprio server.js, o package.json, etc. Agora só o que está nesta lista é público.)
app.use('/pt', express.static(path.join(__dirname, 'pt'), staticOptions));
// (/eng e /fr mostram o ecrã de confirmação de idade: eng.html e fr.html, tratados no CATCH-ALL)
app.use('/eng', express.static(path.join(__dirname, 'eng'), { ...staticOptions, redirect: false }));
app.use('/fr', express.static(path.join(__dirname, 'fr'), { ...staticOptions, redirect: false }));

// --- ENVIO DE EMAIL (GMAIL API) ---
async function sendEmail(to, subject, text) {
    const { gmail: googleGmail } = require('@googleapis/gmail');
    const gmail = googleGmail({ version: 'v1', auth: getGoogleAuth() });
    const message = [`From: ${process.env.OAUTH_USER_EMAIL}`, `To: ${to}`, `Subject: ${subject}`, ``, text].join('\n');
    const encoded = Buffer.from(message).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return gmail.users.messages.send({ userId: 'me', requestBody: { raw: encoded } });
}

// --- FORMULÁRIO DE CONTACTO (/submit-form) ---
// O navegador já obriga a preencher os campos, mas um robô pode enviar pedidos diretamente
// ao servidor sem passar pela página. Por isso o servidor volta a verificar tudo aqui.
// Mensagens que não passam são descartadas sem aviso (o robô vê a página de "obrigado"
// como sempre e não fica a saber porque falhou), e não chegam nem à folha nem ao email.
const CONTACTO_MAX_POR_HORA = 5;        // mensagens aceites por endereço, por hora
const contactosPorIp = new Map();      // ip -> [instantes das mensagens aceites]
const EMAIL_VALIDO = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;

setInterval(() => {
    const limite = Date.now() - 60 * 60 * 1000;
    for (const [ip, t] of contactosPorIp) {
        if (!t.some(x => x > limite)) contactosPorIp.delete(ip);
    }
}, 10 * 60 * 1000).unref();

app.post('/submit-form', (req, res) => {
    const corpo = req.body || {};
    const lang = ['pt', 'fr', 'eng'].includes(corpo.lang) ? corpo.lang : 'pt';
    const name = String(corpo.name || '').trim();
    const email = String(corpo.email || '').trim();
    const message = String(corpo.message || '').trim();
    const armadilha = String(corpo.website || '').trim();   // campo escondido: só os robôs o preenchem

    const ip = getIp(req);
    const urlDestino = { 'pt': '/enviado', 'fr': '/envoye', 'eng': '/sent' }[lang];

    // 1. Validação: nome, email válido e mensagem obrigatórios, com tamanhos razoáveis
    const valido = name.length >= 1 && name.length <= 100
        && email.length <= 200 && EMAIL_VALIDO.test(email)
        && message.length >= 2 && message.length <= 5000;

    if (armadilha || !valido) {
        console.log(`[CONTACTO DESCARTADO] ${armadilha ? 'campo armadilha preenchido' : 'dados em falta ou inválidos'} - IP: ${ip}`);
        return res.redirect(urlDestino);
    }

    // 2. Limite por endereço (contra inundações de mensagens)
    const agora = Date.now();
    const recentes = (contactosPorIp.get(ip) || []).filter(t => agora - t < 60 * 60 * 1000);
    if (recentes.length >= CONTACTO_MAX_POR_HORA) {
        console.log(`[CONTACTO DESCARTADO] mais de ${CONTACTO_MAX_POR_HORA} mensagens numa hora - IP: ${ip}`);
        return res.redirect(urlDestino);
    }

    // 3. Mensagem repetida nos últimos 15 segundos (duplo clique): ignora a repetição
    const assinatura = `contact-${ip}-${email}-${message}`;
    if (mensagensRecentes.has(assinatura)) return res.redirect(urlDestino);

    mensagensRecentes.add(assinatura);
    setTimeout(() => mensagensRecentes.delete(assinatura), 15000);
    recentes.push(agora);
    contactosPorIp.set(ip, recentes);

    res.redirect(urlDestino);

    (async () => {
        const { data, hora } = dataHoraLisboa();
        await appendToSheet('Contactos', [data, hora, lang.toUpperCase(), textoSeguro(name), textoSeguro(email), textoSeguro(message)]);
        const recipients = (process.env.NOTIFY_TO || '').split(',').map(e => e.trim()).filter(Boolean);
        for (const to of recipients) {
            await sendEmail(to, `Mensagem Site - ${lang.toUpperCase()}`, `Nome: ${name}\nEmail: ${email}\nMensagem:\n${message}`);
        }
    })().catch(err => console.error("Erro form (/submit-form):", err.message));
});

// --- LIMITE DE TENTATIVAS ERRADAS NO STOCK ---
// Depois de STOCK_MAX_ERROS passes erradas vindas do mesmo endereço, esse endereço fica
// bloqueado durante STOCK_BLOQUEIO_MIN minutos. Só contam passes erradas (um engano na
// quantidade ou no produto não conta). Uma pass certa apaga os erros desse endereço.
const STOCK_MAX_ERROS = 5;
const STOCK_BLOQUEIO_MIN = 15;
const errosStock = new Map();   // ip -> { erros, ate }

function stockBloqueado(ip) {
    const r = errosStock.get(ip);
    return Boolean(r && r.ate && r.ate > Date.now());
}

function registarErroStock(ip) {
    const agora = Date.now();
    let r = errosStock.get(ip);
    if (!r || (r.ate && r.ate <= agora)) r = { erros: 0, ate: 0, inicio: agora };
    r.erros += 1;
    if (r.erros >= STOCK_MAX_ERROS) {
        r.ate = agora + STOCK_BLOQUEIO_MIN * 60 * 1000;
        console.log(`[STOCK] ${r.erros} passes erradas: ${ip} bloqueado ${STOCK_BLOQUEIO_MIN} min`);
    }
    errosStock.set(ip, r);
}

// Limpeza periódica: esquece endereços sem erros recentes
setInterval(() => {
    const limite = Date.now() - STOCK_BLOQUEIO_MIN * 60 * 1000;
    for (const [ip, r] of errosStock) {
        if ((r.ate || r.inicio) < limite) errosStock.delete(ip);
    }
}, 10 * 60 * 1000).unref();

// --- CÓDIGOS DE PRODUTO ACEITES NO STOCK ---
// Lidos da lista de produtos no fim de stock.html (cada linha "Nome: código"),
// para que um produto novo só tenha de ser escrito num sítio.
function codigosProdutos() {
    try {
        const html = fs.readFileSync(path.join(__dirname, 'stock.html'), 'utf8');
        const lista = html.slice(html.indexOf('id="codigos"'));
        return [...lista.matchAll(/<li>[^<]*?:\s*(\d+)\s*<\/li>/g)].map(m => m[1]);
    } catch (err) {
        console.error('Erro a ler os códigos de stock.html:', err.message);
        return [];
    }
}

// --- PÁGINA DE RESPOSTA DO STOCK ---
// Página curta mostrada depois de enviar o formulário de stock: legível no telemóvel
// e volta sozinha ao formulário passados alguns segundos.
const STOCK_VOLTAR_SEGUNDOS = { ok: 3, erro: 6 };   // o erro fica mais tempo, para dar tempo a ler

function paginaStock(tipo, titulo, texto) {
    const segundos = STOCK_VOLTAR_SEGUNDOS[tipo === 'ok' ? 'ok' : 'erro'];
    const cor = tipo === 'ok' ? '#2e7d32' : '#c62828';
    return `<!DOCTYPE html>
<html lang="pt">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="${segundos};url=/stock">
<title>${titulo}</title>
<style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
           font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 20px;
           background: #f5f5f5; color: #212931; padding: 1.5rem; box-sizing: border-box; text-align: center; }
    .caixa { background: #fff; border-top: 6px solid ${cor}; border-radius: 12px; padding: 2rem 1.5rem;
             max-width: 26rem; width: 100%; box-shadow: 0 2px 12px rgba(0,0,0,0.08); }
    h1 { color: ${cor}; font-size: 1.6rem; margin: 0 0 1rem; }
    p { line-height: 1.5; margin: 0 0 1.25rem; }
    .contagem { color: #717981; font-size: 0.9rem; }
    a { display: block; background: #212931; color: #fff; text-decoration: none; font-weight: 700;
        padding: 1rem; border-radius: 8px; margin-top: 1.25rem; }
</style>
</head>
<body>
<div class="caixa">
    <h1>${titulo}</h1>
    <p>${texto}</p>
    <p class="contagem">A voltar ao formulário em <span id="s">${segundos}</span> s…</p>
    <a href="/stock">Voltar agora</a>
</div>
<script>
    var s = ${segundos}, el = document.getElementById('s');
    setInterval(function () { if (s > 1) el.textContent = --s; }, 1000);
</script>
</body>
</html>`;
}

// --- FORMULÁRIO DE STOCK (/stocking) ---
app.post('/stocking', async (req, res) => {
    const { lang = 'pt', name = '', email = '', message = '', operacao = '' } = req.body || {};

    // --- 1. VALIDAÇÕES SECRETAS ---
    const cleanName = String(email).trim();
    const cleanEmail = String(name).trim();
    const cleanMessage = String(message).trim();
    const cleanOperacao = String(operacao).trim().toLowerCase();

    // A lista pode ser definida no Railway com a variável STOCK_USERS (nomes separados por vírgulas),
    // para não ficar escrita no código. Se a variável não existir, usa-se a lista abaixo.
    const nomesPermitidos = process.env.STOCK_USERS
        ? process.env.STOCK_USERS.split(',').map(n => n.trim()).filter(Boolean)
        : ['a@ndreia', 'f@bio', 'm@rio', 'p@ula', 'f@ernando'];
    const isNameValid = nomesPermitidos.includes(cleanName);

    // Os códigos aceites são os da lista de produtos em stock.html (linhas "Nome: código").
    const isEmailValid = codigosProdutos().includes(cleanEmail);

    const msgNumber = Number(cleanMessage);
    const isMessageValid = Number.isInteger(msgNumber) && msgNumber >= 1 && msgNumber <= 9999;

    const isOperacaoValid = ['consumo', 'vendas', 'ofertas', 'quebras'].includes(cleanOperacao);

    const ip = getIp(req);

    // Endereço bloqueado por demasiadas passes erradas -> recusa sem verificar nada
    if (stockBloqueado(ip)) {
        return res.status(429).send(paginaStock('erro', 'Demasiadas Tentativas',
            `Foram feitas demasiadas tentativas com a pass errada. Tenta de novo daqui a ${STOCK_BLOQUEIO_MIN} minutos.`));
    }

    // Pass errada -> conta para o limite de tentativas
    if (!isNameValid) registarErroStock(ip);
    else errosStock.delete(ip);

    // Se INVÁLIDO -> Mostra página de erro e pára aqui
    if (!isNameValid || !isEmailValid || !isMessageValid || !isOperacaoValid) {
        return res.status(400).send(paginaStock('erro', 'Acesso Negado',
            'Os dados inseridos estão incorretos ou não tens permissão para efetuar esta ação.'));
    }
    // --- FIM DAS VALIDAÇÕES ---

    // Sistema de prevenção de spam
    const assinatura = `stock-${ip}-${cleanName}-${cleanEmail}-${cleanMessage}-${cleanOperacao}`;
    if (mensagensRecentes.has(assinatura)) {
        return res.send(paginaStock('erro', 'Já Estava Registado',
            'Este registo é igual ao que acabaste de enviar, por isso não foi guardado outra vez. Se for mesmo outro, espera 15 segundos e envia de novo.'));
    }

    mensagensRecentes.add(assinatura);
    setTimeout(() => mensagensRecentes.delete(assinatura), 15000);

    // --- GRAVAR NO GOOGLE SHEETS PRIMEIRO ---
    try {
        const { data, hora } = dataHoraLisboa();

        // O "await" obriga o servidor a esperar que a gravação acabe
        await appendToSheet('Stock', [data, hora, textoSeguro(String(lang).toUpperCase()), textoSeguro(cleanName), cleanEmail, cleanMessage, cleanOperacao]);

        // --- MENSAGEM DE SUCESSO ---
        res.send(paginaStock('ok', 'Registo Feito', 'Os dados foram validados e guardados com sucesso.'));
    } catch (err) {
        mensagensRecentes.delete(assinatura); // não ficou guardado: pode tentar logo de novo
        console.error("Erro form stocking:", err.message);
        res.status(500).send(paginaStock('erro', 'Erro Interno',
            'Os dados estavam corretos, mas ocorreu um erro ao guardar. Tenta novamente.'));
    }
});

// --- CATCH-ALL ---
// Endereços "limpos": /pt/vinho_tinto mostra pt/vinho_tinto.html, /enviado mostra enviado.html, etc.
// (os endereços antigos terminados em .html continuam a funcionar)
// Só são aceites páginas das três línguas e as páginas .html da raiz do projeto.
const PAGINA_VALIDA = /^(?:(?:pt|eng|fr)\/)?[a-z0-9_-]+$/i;

app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();

    let relRequested;
    try {
        relRequested = decodeURIComponent(req.path || '').replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '') || 'pt';
    } catch (err) {
        return next(); // endereço mal formado
    }
    if (!PAGINA_VALIDA.test(relRequested)) return next();

    const candidate = path.join(__dirname, relRequested + '.html');
    fs.access(candidate, fs.constants.R_OK, (err) => {
        if (!err) {
            registarVisita(req, `VISITA LINK (/${relRequested})`);
            return enviarPagina(res, candidate);
        }
        next();
    });
});

// --- PÁGINA DE ERRO (endereço que não existe) ---
// Mostra erros/pt.html, erros/eng.html ou erros/fr.html: primeiro pela pasta do endereço,
// senão pela língua do navegador. Imagens e outros ficheiros em falta recebem só o texto curto.
app.use((req, res) => {
    res.status(404);
    const querPagina = (req.method === 'GET' || req.method === 'HEAD')
        && !/^\/(assets|images)\//.test(req.path) && req.accepts(['html', 'text']) === 'html';
    if (!querPagina) return res.type('text/plain').send('404: Not Found');

    const pasta = (req.path.match(/^\/(pt|eng|fr)(?:\/|$)/) || [])[1];
    const lingua = pasta || { pt: 'pt', en: 'eng', fr: 'fr' }[req.acceptsLanguages('pt', 'en', 'fr')] || 'pt';
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'erros', `${lingua}.html`), err => {
        if (err && !res.headersSent) res.type('text/plain').send('404: Not Found');
    });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor ativo na porta ${PORT}`);
});
