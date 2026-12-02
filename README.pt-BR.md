# Simulador de Impressora ESC/POS

Teste a impressão de cupons e pedidos de cozinha do seu PDV ou sistema de pedidos sem uma impressora
física. Envie bytes ESC/POS via TCP e veja o cupom aparecer ao vivo no navegador.

[English](README.md)

![Visualização de um cupom ao vivo](docs/demo.gif)

- Rode várias impressoras virtuais com papel de 58 mm ou 80 mm.
- Visualize texto formatado, QR codes, códigos de barras e imagens. Inspecione os comandos e os bytes recebidos.
- Use a API HTTP para aguardar impressões e conferir o conteúdo dos cupons em testes de ponta a ponta.
- Simule falta de papel, tampa aberta, erro de guilhotina e falhas de conexão. Consulte o status via ESC/POS.
- Teste a descoberta na rede local com mDNS/DNS-SD e SNMP somente leitura, quando habilitados.

| Cupom | Pedido de cozinha | Log de comandos |
|---|---|---|
| ![Cupom](docs/screenshot.png) | ![Pedido de cozinha](docs/screenshot-dark.png) | ![Log de comandos](docs/screenshot-commands.png) |

## Início rápido

Clone o repositório e use o Docker Compose para subir uma impressora de 80 mm na porta `9100` e
outra de 58 mm na porta `9101`.

```sh
git clone https://github.com/segabrielcarvalho/escpos-printer-simulator.git
cd escpos-printer-simulator
docker compose up --build -d
```

Abra <http://localhost:8080> e envie um cupom de exemplo de outro terminal com Node.js ou Python 3.

```sh
node examples/print-demo.mjs 127.0.0.1 9100 48
# Ou: python3 examples/print_demo.py 127.0.0.1 9100 48
```

Para testar seu sistema na mesma máquina, configure a impressora como TCP bruto / JetDirect em
`127.0.0.1:9100`. Use a porta `9101` para a impressora de cozinha. A interface web e a API não exigem
autenticação. Use o Compose em uma rede de desenvolvimento confiável.

### Sem Docker

Na pasta do repositório, execute com Node.js 24 ou mais recente. O simulador roda sem dependências npm de produção.

```sh
BIND_HOST=127.0.0.1 npm start
```

A impressora escuta na porta `9100` e a interface web na `8080`. Os cupons são salvos em `./data`.
Veja [exemplos](examples/) de cupons e [limitações](#limitações) para conferir a cobertura do protocolo.

## Configuração

Tudo é configurado por variáveis de ambiente.

| Variável | Padrão | Descrição |
|---|---|---|
| `PRINTERS` | *(uma impressora)* | Várias impressoras: `id:porta[:papel-mm[:colunas[:página-de-código]]]` separadas por `,`, por exemplo `caixa:9100:80:48:cp850,cozinha:9101:58:32:cp860`. Também aceita um array JSON: `[{"id":"bar","name":"Bar","port":9102,"paperWidth":58,"columns":32,"codePage":"cp860","manufacturer":"...","model":"...","serial":"..."}]` |
| `PRINTER_NAME` | `Receipt printer` | Nome da impressora única quando `PRINTERS` não está definida |
| `PRINTER_PORT` | `9100` | Porta TCP da primeira impressora (as demais usam as portas seguintes por padrão) |
| `PAPER_WIDTH` | `80` | Largura do papel em mm. `80` = 576 pontos, `58` = 384 pontos |
| `COLUMNS` | `48` em 80 mm, `32` em 58 mm | Colunas da fonte A. `42` em 80 mm dá uma linha de 504 pontos |
| `CODEPAGE` | `cp437` | Página de código ao ligar / após `ESC @`: `cp437`, `cp850`, `cp860`, `cp863`, `cp865`, `cp858`, `cp852`, `cp866`, `cp1252`, `iso8859-15` |
| `PRINTER_MANUFACTURER` / `PRINTER_MODEL` | `ESC/POS Simulator` / `Virtual Thermal Printer` | Identidade informada no `GS I`, nos registros TXT do mDNS e no SNMP |
| `HTTP_PORT` | `8080` | Interface web e API |
| `BIND_HOST` | `0.0.0.0` | Endereço em que escuta |
| `DATA_DIR` | `/data` (imagem), `./data` | Onde os jobs são gravados |
| `PERSIST` | `true` | `false` guarda os jobs só na memória |
| `MAX_JOBS` | `500` | Acima desse número, os jobs mais antigos são apagados (`0` = sem limite) |
| `MAX_JOB_AGE_HOURS` | `0` | Apaga jobs mais antigos que isso (`0` = mantém) |
| `MAX_JOB_BYTES` | `16777216` | Um job é cortado (e a conexão fechada) nesse tamanho |
| `JOB_IDLE_TIMEOUT_MS` | `0` | Para clientes que mantêm a conexão aberta: encerra o job após esse tempo de silêncio (`0` = um job por conexão) |
| `DRAWER_OPEN_MS` | `3000` | Após um pulso de gaveta, o sensor informa "aberta" por esse tempo (`0` = nunca) |
| `LAN_MODE` | `false` | Liga mDNS e SNMP (veja [IP próprio na rede local](#ip-próprio-na-rede-local)) |
| `MDNS_ENABLED` / `SNMP_ENABLED` | `LAN_MODE` | Liga ou desliga cada serviço de descoberta |
| `MDNS_HOSTNAME` | hostname do container | Anunciado como `<nome>.local` |
| `ADVERTISE_IP` | primeiro IPv4 do container | Endereço anunciado no mDNS |
| `SNMP_PORT` / `SNMP_COMMUNITY` | `161` / `public` | Agente SNMP v1/v2c somente leitura |
| `SNMP_SYS_OBJECT_ID` | `1.3.6.1.4.1.8072.3.2.10` | Valor do `sysObjectID` (use o OID do fabricante se o seu software exigir) |
| `SNMP_SYS_LOCATION` / `SNMP_SYS_CONTACT` | vazio | `sysLocation` / `sysContact` |

**Uma conexão é um job.** O job termina quando o cliente fecha a conexão, como numa impressora real de
porta "raw". Conexões que só consultam status (`DLE EOT`, `GS r`...) e não imprimem nada não criam jobs,
então quem faz polling de status não enche a lista.

## Comandos ESC/POS suportados

Cada comando abaixo tem teste de unidade em [`test/decoder.test.ts`](test/decoder.test.ts).
Qualquer outro comando nunca derruba o job: aparece no log de comandos como *não suportado*, com os bytes
em hexadecimal, e a decodificação continua. Comandos que trazem o próprio tamanho (`GS ( ...`, `ESC ( ...`,
`FS ( ...`, `GS 8 L`) são pulados com exatidão.

| Comando | Bytes | O que o simulador faz |
|---|---|---|
| Inicialização | `ESC @` | Restaura estilos, alinhamento, página de código, espaçamento e margens; descarta a linha ainda não impressa |
| Texto, LF, CR, HT | `20..FF`, `0A`, `0D`, `09` | Imprime texto na página de código ativa. Quebra a linha na largura do papel. CR é ignorado. Tabulação a cada 8 colunas |
| Tabulações | `ESC D n1..nk NUL` | Posições de tabulação personalizadas |
| Posição absoluta / relativa | `ESC $`, `ESC \` | Move a posição de impressão dentro da linha |
| Alinhamento | `ESC a n` | Esquerda, centro, direita |
| Modo de impressão | `ESC ! n` | Fonte B, negrito, altura dupla, largura dupla, sublinhado |
| Negrito / dupla passada | `ESC E n`, `ESC G n` | Negrito |
| Sublinhado | `ESC - n` | 1 ou 2 pontos |
| Tamanho do caractere | `GS ! n` | Largura e altura de ×1 a ×8 |
| Fonte | `ESC M n` | Fonte A (12×24), fonte B (9×17). A fonte C é desenhada como B |
| Inverso | `GS B n` | Branco sobre preto |
| Invertido, rotação, cor | `ESC { n`, `ESC V n`, `ESC r n` | De cabeça para baixo e rotação de 90°; vermelho (segunda cor) |
| Espaçamento entre caracteres | `ESC SP n` | Espaço à direita |
| Entrelinha | `ESC 2`, `ESC 3 n` | Padrão (30 pontos) ou n pontos |
| Margens | `GS L`, `GS W` | Margem esquerda e largura da área de impressão |
| Página de código | `ESC t n` | 0 PC437, 2 PC850, 3 PC860 (português), 4 PC863, 5 PC865, 16 WPC1252, 17 PC866, 18 PC852, 19 PC858, 40 ISO-8859-15 |
| Avanço | `ESC d n`, `ESC J n`, `LF` | n linhas, n pontos |
| Corte | `GS V m`, `GS V m n`, `ESC i`, `ESC m` | Total ou parcial, com ou sem avanço. Aparece como linha de corte no cupom |
| Gaveta | `ESC p m t1 t2`, `DLE DC4 1 m t` | Pino 2 ou 5 e tempo do pulso. Aparece como marcador. Em seguida o sensor da gaveta informa "aberta" |
| Buzzer | `ESC B n t`, `ESC ( A` | Aparece como marcador |
| Códigos de barras | `GS k` (as duas formas), `GS h`, `GS w`, `GS H`, `GS f` | UPC-A, UPC-E, EAN-13, EAN-8, CODE39, ITF, CODABAR, CODE93, CODE128 (com conjuntos `{A`/`{B`/`{C`), dígitos verificadores, altura, largura do módulo, posição e fonte do HRI. Dados inválidos são sinalizados, como uma impressora se recusaria a imprimir |
| QR code | `GS ( k` cn=49: fn 65, 67, 69, 80, 81 | Modelo, tamanho do módulo, correção de erro L/M/Q/H, armazenar, imprimir. Desenhado como QR code de verdade, legível |
| Outros códigos 2D | `GS ( k` cn=48, 50–54 | PDF417, MaxiCode, DataMatrix, Aztec...: reconhecidos e desenhados como marcador com os dados |
| Imagem raster | `GS v 0 m` | Normal, largura dupla, altura dupla, quádrupla |
| Imagem em colunas | `ESC * m` | 8 e 24 pontos, densidade simples e dupla. Faixas consecutivas viram uma só imagem |
| Gráficos | `GS ( L` / `GS 8 L` fn 112 + fn 50 | Armazena gráfico raster e imprime (monocromático) |
| Imagem carregada | `GS *`, `GS /` | Define e imprime |
| Imagens NV | `FS p` | Marcador (a imagem fica na memória da impressora) |
| Status | `DLE EOT n`, `GS r n`, `GS I n`, `GS a n` | Respondidos, veja abaixo |

### Páginas de código

O texto é decodificado com a tabela escolhida por `ESC t`. **CP850** e **CP860** cobrem o português
(`ã õ ç á é í ó ú â ê ô à Ã Õ Ç ...`). A tabela ao ligar é a de `CODEPAGE`.
As tabelas são geradas a partir dos codecs do Python por [`scripts/gen-codepages.py`](scripts/gen-codepages.py).

## Respostas de status

Os valores seguem a convenção ESC/POS da Epson, usada pela maioria das impressoras térmicas.

| Condição (painel / API) | `DLE EOT 1` | `DLE EOT 2` | `DLE EOT 3` | `DLE EOT 4` | `GS r 1` |
|---|---|---|---|---|---|
| Online | `12` | `12` | `12` | `12` | `00` |
| Tampa aberta | `1A` (offline) | `16` | `12` | `12` | `00` |
| Sem papel | `1A` (offline) | `32` | `12` | `7E` | `0F` |
| Papel acabando | `12` | `12` | `12` | `1E` | `03` |
| Erro de guilhotina | `1A` (offline) | `52` | `1A` | `12` | `00` |
| Gaveta aberta | `16` | `12` | `12` | `12` | `00` (`GS r 2` = `01`) |

- O `DLE EOT` é respondido **assim que chega**, mesmo no meio de um job. Bytes dentro de dados de imagem
  que por acaso parecem `DLE EOT` não são tratados como consulta.
- O `GS a n` (Automatic Status Back) envia o bloco ASB de 4 bytes quando é ativado e de novo a cada
  mudança de condição.
- O `GS I n` devolve os IDs de modelo/tipo/versão e os textos de fabricante, modelo, número de série e
  firmware.
- O painel web mostra os bytes que a impressora responderia agora.
- Jobs recebidos com a tampa aberta, sem papel ou com erro de guilhotina são guardados mas marcados como
  **"not printed"** (não impresso), porque uma impressora real não os teria impresso.

## Modos de falha

Escolha o modo de cada impressora no painel web ou pela API.

| Modo | O que o cliente percebe |
|---|---|
| `online` | Impressora normal |
| `offline` | Porta fechada: `ECONNREFUSED` |
| `hang` (trava) | Aceita a conexão e não lê nem responde nada. Consultas de status estouram o timeout e a escrita bloqueia quando os buffers TCP enchem |
| `reset` | Lê `resetAfterBytes` bytes e envia um TCP RST (`ECONNRESET`). O job parcial é guardado |
| `close` | Aceita a conexão e fecha na hora, sem ler |
| `slow` (lento) | Lê `bytesPerSecond` bytes por segundo, com contrapressão TCP de verdade |

As condições da impressora (`coverOpen`, `paperOut`, `paperNearEnd`, `cutterError`, `drawerOpen`)
independem do modo e alteram os bytes de status.

> **Portas publicadas pelo Docker em `localhost`.** Com `-p 9100:9100`, as conexões para `localhost`
> passam pelo proxy do Docker, que aceita a conexão TCP ele mesmo. O proxy esconde o `offline` (você recebe
> uma conexão que fecha em vez de `ECONNREFUSED`) e o `reset` (você recebe um fechamento normal). Conecte
> no IP do container, no IP da máquina na rede a partir de outro computador, ou use `--network host` ou o
> [modo LAN](#ip-próprio-na-rede-local) para ver o comportamento exato. Os demais modos se comportam igual
> nos dois casos.

## Interface web

- Jobs de todas as impressoras, o mais recente no topo, atualizados ao vivo (Server-Sent Events). Filtro
  por impressora e busca no texto impresso.
- Cada job é desenhado como papel na largura certa (58/80 mm), com fontes, negrito, sublinhado, tamanhos,
  texto invertido, alinhamento, códigos de barras, QR codes e imagens. Cortes e aberturas de gaveta ficam
  marcados.
- Abas: **Receipt** (cupom), **Text** (texto puro), **Commands** (cada comando decodificado com offset e
  bytes, com os não suportados destacados) e **Hex** (hex dump). Download dos bytes crus em `.bin`.
- Por impressora: status, contadores de conexão, modo de falha e condições, e os bytes de status atuais.
- Funciona sem internet: sem CDN nem fontes externas. Tema claro e escuro, e dá para usar no celular.

## API HTTP

As respostas são JSON, salvo indicação em contrário. Os ids dos jobs ordenam por tempo.

| Método e caminho | Descrição |
|---|---|
| `GET /api/health` | Verificação de saúde (usada pelo `HEALTHCHECK` do Docker) |
| `GET /api/printers` | Impressoras com estado, contadores e bytes de status atuais |
| `GET /api/printers/{id}` | Uma impressora |
| `PUT /api/printers/{id}/state` | Muda o modo e as condições. Corpo (qualquer subconjunto): `{"mode":"online\|offline\|hang\|reset\|close\|slow","resetAfterBytes":64,"bytesPerSecond":256,"paperOut":false,"paperNearEnd":false,"coverOpen":false,"cutterError":false,"drawerOpen":false}` |
| `POST /api/printers/{id}/print` | Imprime os bytes ESC/POS enviados no corpo da requisição (sem respostas de status) |
| `GET /api/jobs?printer=&q=&since=&limit=` | Lista jobs (o mais recente primeiro). `q` busca no texto impresso. `since` (epoch em ms ou data ISO) mantém os jobs terminados a partir desse instante |
| `GET /api/jobs/wait?printer=&since=&timeout=` | **Aguarda o próximo job** (long poll; padrão 30 s, máximo 300 s). Com `since`, responde na hora se já chegou um job depois desse instante. `408` se o tempo acabar |
| `GET /api/jobs/latest?printer=` | Job mais recente |
| `GET /api/jobs/{id}` | Metadados do job, texto puro e modelo de renderização |
| `GET /api/jobs/{id}/text` | Texto puro (`text/plain`). Elementos gráficos viram marcadores como `[QR ...]`, `[BARCODE EAN13 ...]`, `[CUT]` |
| `GET /api/jobs/{id}/commands` | Log de comandos decodificados |
| `GET /api/jobs/{id}/raw` | Bytes crus (download `.bin`) |
| `GET /api/jobs/{id}/hex` | Hex dump (`text/plain`) |
| `DELETE /api/jobs/{id}` | Apaga um job |
| `DELETE /api/jobs?printer=` | Apaga todos os jobs (ou todos os de uma impressora) |
| `GET /api/events` | Server-Sent Events: `job`, `job-deleted`, `jobs-cleared`, `printer` |

Os metadados do job incluem `bytes`, `endReason` (`closed`, `client-reset`, `simulated-reset`,
`idle-timeout`, `size-limit`), `printed`, as condições da impressora no momento, quantos bytes de status
foram devolvidos e a contagem de cortes, aberturas de gaveta, códigos de barras, QR codes, imagens e
comandos não suportados.

### Uso em testes automatizados

Com o Compose em execução, envie um cupom de exemplo e confira a última impressão com `curl` e `jq`. Para aguardar um novo cupom em um teste, use `/api/jobs/wait`.

```sh
node examples/print-demo.mjs 127.0.0.1 9100 48
curl -fsS 'http://localhost:8080/api/jobs/latest?printer=receipt' |
  jq -e '.printed and (.text | contains("CAFÉ SIMULAÇÃO"))'

# Simula falta de papel e depois restaura a impressora
curl -fsS -X PUT http://localhost:8080/api/printers/receipt/state -d '{"paperOut":true}'
curl -fsS -X PUT http://localhost:8080/api/printers/receipt/state -d '{"paperOut":false}'
```

## IP próprio na rede local

Para softwares que descobrem impressoras sozinhos, cada impressora virtual pode ser um aparelho na sua
rede, com IP e MAC próprios. O [`docker-compose.lan.yml`](docker-compose.lan.yml) cria duas impressoras
numa rede **macvlan**:

```sh
cp lan.env.example lan.env     # ajuste interface (LAN_PARENT), sub-rede, gateway, IPs e MACs
docker compose --env-file lan.env -f docker-compose.lan.yml up -d
```

Cada impressora responde em `http://<ip>/` (interface web), `<ip>:9100` (impressão), `<nome>.local`
(mDNS) e `<ip>:161/udp` (SNMP). `LAN_MODE=true` liga o mDNS e o SNMP. Escolha endereços fora da faixa
do DHCP.

**Wi-Fi:** a maioria dos pontos de acesso descarta quadros de endereços MAC que não conhece, então o
macvlan costuma não funcionar em Wi-Fi. Use **ipvlan L2**. Nesse caso todas as impressoras compartilham o
MAC da máquina:

```sh
docker compose --env-file lan.env -f docker-compose.lan.yml -f docker-compose.lan.ipvlan.yml up -d
```

**A própria máquina não alcança os containers macvlan.** É assim que o macvlan funciona no Linux: o
tráfego entre a interface pai e as interfaces macvlan filhas não é comutado. Os outros computadores da
rede alcançam normalmente. Para acessar as impressoras a partir da própria máquina Docker, crie uma
interface macvlan "shim" no host (exemplo: interface `eth0`, impressoras em `192.168.1.240/29` e um
endereço livre, `192.168.1.239`, para a shim):

```sh
sudo ip link add escpos-shim link eth0 type macvlan mode bridge
sudo ip addr add 192.168.1.239/32 dev escpos-shim
sudo ip link set escpos-shim up
sudo ip route add 192.168.1.240/29 dev escpos-shim
# para desfazer: sudo ip link del escpos-shim
```

(Esses comandos não sobrevivem a um reboot; use a configuração de rede da sua distribuição para torná-los
permanentes.)

### O que cada método de descoberta enxerga

| Método | O que encontra | Observações |
|---|---|---|
| Varredura de porta (ex.: `nmap -p 9100 192.168.1.0/24`, o botão "procurar impressoras na rede" de muitos PDVs) | Todo IP de impressora com a 9100 aberta | Funciona em qualquer modo; no modo LAN cada impressora tem o próprio IP |
| **mDNS / DNS-SD** (`_pdl-datastream._tcp`; Bonjour/Avahi, macOS, Linux, apps iOS/Android) | Nome da instância, `<host>.local`, IP, porta 9100, TXT `ty`, `product`, `usb_MFG`, `usb_MDL`, `note`, `adminurl` | Multicast exige a mesma rede L2, então precisa do modo LAN (não funciona com porta publicada). Responde a consultas multicast normais, perguntas QU e consultas unicast legadas. Não faz verificação de conflito de nome: dê um nome único a cada impressora |
| **SNMP v1/v2c**, somente leitura (ferramentas de descoberta de impressoras, alguns drivers e sistemas de monitoramento) | `sysDescr`, `sysObjectID`, `sysUpTime`, `sysName`, `sysContact`, `sysLocation`, `ifPhysAddress`, `hrDeviceType` (impressora), `hrDeviceDescr`, `hrDeviceStatus`, `hrPrinterStatus`, `hrPrinterDetectedErrorState`, `prtGeneralPrinterName`, `prtGeneralSerialNumber`, `prtConsoleDisplayBufferText` | Os objetos de status seguem o painel: sem papel → `noPaper`, tampa aberta → `doorOpen`, papel acabando → `lowPaper`, erro de guilhotina → `jammed`, e o `hrPrinterStatus` vira `other(1)` enquanto a impressora está offline |
| **WSD** (Web Services for Devices, o assistente "Adicionar impressora" do Windows) | Não suportado | Fora do escopo. O Windows ainda pode usar a impressora como "Porta TCP/IP padrão" na 9100 |
| **Spooler / drivers do Windows** | Não suportado | Fora do escopo. O simulador só fala ESC/POS "raw" pela rede |

O `scripts/lan-test/run.sh` comprova tudo isso numa rede Docker isolada: sobe duas impressoras com IP e
MAC fixos e, a partir de outro container, verifica a varredura de porta, a consulta mDNS, os objetos SNMP
(antes e depois de "sem papel" + "tampa aberta") e o `DLE EOT`, depois remove tudo:

```sh
sh scripts/lan-test/run.sh macvlan
sh scripts/lan-test/run.sh ipvlan
```

Observação: `dig -p 5353 @224.0.0.251 ...` costuma dar timeout mesmo com o respondedor respondendo. As
versões recentes do `dig` ignoram respostas que vêm do endereço da própria impressora. Use
`avahi-browse -rt _pdl-datastream._tcp`, `dns-sd -B _pdl-datastream._tcp` ou
`nmap --script broadcast-dns-service-discovery`.

## Impressoras seriais

Não há porta serial dentro do container, mas dá para ligar uma porta serial virtual (pty) à porta TCP com
o `socat`. O software que escreve na pty imprime no simulador, e as respostas de status voltam pela pty:

```sh
socat pty,link=/tmp/ttyV0,raw,echo=0 tcp:localhost:9100
# a sua aplicação escreve em /tmp/ttyV0
```

A conexão TCP dura enquanto o `socat` estiver rodando; use `JOB_IDLE_TIMEOUT_MS=1000` para separar os
jobs por silêncio.

## Como é feito (e por quê)

- **Node.js 24 + TypeScript, sem dependências de runtime.** O Node 24 roda arquivos `.ts` diretamente
  (type stripping): não há etapa de build nem `dist/` desatualizado. Servidor TCP, servidor HTTP, SSE,
  mDNS e SNMP usam só a biblioteca padrão (`net`, `http`, `dgram`). Poucas dependências deixam o projeto
  fácil de auditar e de manter. TypeScript e `@types/node` servem apenas para checagem de tipos no
  desenvolvimento e no CI.
- **Tudo escrito do zero:** o decodificador ESC/POS incremental, o gerador de QR code (versões 1–40,
  todos os níveis de correção), os geradores de código de barras, as tabelas de página de código, o
  respondedor mDNS e o agente BER/SNMP. As saídas de QR e EAN/UPC foram conferidas com decodificadores
  independentes.
- **Imagem:** `node:24-alpine` (cerca de 170 MB, quase tudo do runtime do Node). O `Dockerfile`
  multi-stage checa os tipos e roda a suíte de testes inteira durante o build; o estágio final não tem
  `node_modules`, roda com o usuário sem privilégios `node` e tem `HEALTHCHECK`. Um binário Go ou Rust
  sobre `scratch` ficaria menor. O Node foi escolhido para que quem escreve software web ou de PDV consiga
  ler e alterar o código, a interface e os testes numa linguagem só.
- **Armazenamento:** cada job é `DATA_DIR/jobs/<id>.bin` (bytes crus) mais `<id>.json` (metadados). Os
  cupons são decodificados de novo a partir dos bytes crus quando abertos, então melhorias no
  decodificador valem também para jobs antigos.

```
src/
  escpos/      decodificador, páginas de código, códigos de barras + QR, texto, modelo de renderização
  printer/     servidor TCP por impressora, modos de falha, bytes de status
  store/       persistência e retenção de jobs
  http/        API, SSE, arquivos estáticos
  discovery/   respondedor mDNS/DNS-SD, agente SNMP
web/           o visualizador (HTML/CSS/JS puro, renderização em canvas)
test/          testes de unidade + teste de integração (sockets de verdade)
examples/      clientes em Node, Python e shell
```

## Desenvolvimento

```sh
npm install          # só ferramentas de desenvolvimento (TypeScript, @types/node)
npm run dev          # reinicia a cada alteração
npm run typecheck
npm test             # testes de unidade + integração (sobe o simulador no processo, em portas aleatórias)

# rodar o teste de integração contra um container já em execução:
SIM_HOST=172.17.0.2 SIM_TCP_PORT=9100 SIM_HTTP_PORT=8080 npm run test:integration
```

## Limitações

- **Simula o protocolo, não a máquina.** Não há firmware, cabeça de impressão, motor, sensores de papel
  nem mecânica de guilhotina, e nem o tempo real de impressão. Mostra o que a impressora recebeu para
  imprimir, não uma foto do que um modelo específico produziria. Os caracteres usam a fonte monoespaçada
  do navegador, não as fontes da ROM da impressora.
- **Páginas de código:** as tabelas listadas acima. `ESC R` (conjuntos internacionais), caracteres
  definidos pelo usuário (`ESC &`), modos Kanji/multibyte e impressão em UTF-8 são reconhecidos mas não
  aplicados.
- **Não implementado:** modo página (`ESC L`, `ESC W`...), macros, imagens NV/carregadas na memória da
  impressora (`FS p` mostra um marcador), renderização de PDF417/DataMatrix/Aztec/MaxiCode (marcadores),
  Star Line Mode e outras linguagens que não são ESC/POS, e o comportamento de buffer de recepção cheio de
  uma impressora real.
- **Rede:** só TCP "raw" (9100). Sem LPD, IPP, WSD, USB ou Bluetooth. Spooler e drivers do Windows estão
  fora do escopo. O mDNS não faz verificação de conflito e não tem IPv6. O SNMP é v1/v2c somente leitura
  (sem v3 e sem traps).
- **Sem autenticação:** a interface web e a API são abertas. Rode numa máquina de desenvolvimento ou numa
  rede confiável, não na Internet.

## Como contribuir

Contribuições são bem-vindas: novos comandos, particularidades de impressoras, correções de
renderização, traduções. Veja o [CONTRIBUTING.md](CONTRIBUTING.md). Inclua um teste de unidade com os bytes
exatos para cada comando novo.

## Licença

[MIT](LICENSE) © 2026 Gabriel Carvalho
