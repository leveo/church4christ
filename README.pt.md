<p align="center">
  <a href="https://equipworks.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/EquipWorks/.github/main/banners/church4christ-dark.webp">
      <img src="https://raw.githubusercontent.com/EquipWorks/.github/main/banners/church4christ-light.webp" width="100%" alt="Church4Christ, an EquipWorks project">
    </picture>
  </a>
</p>

# Church4Christ: software de código aberto para gestão de igrejas e site da igreja

<p align="center"><a href="README.md">English</a> · <a href="README.zh.md">简体中文</a> · <a href="README.es.md">Español</a> · <b>Português (Portugal)</b> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.ms.md">Bahasa Melayu</a> · <a href="README.id.md">Bahasa Indonesia</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.hi.md">हिन्दी</a></p>

<p align="center">
  <a href="https://church4christ.org/"><b>Site</b></a> ·
  <a href="https://demo.church4christ.org">Demonstração ao vivo</a> ·
  <a href="docs/setup.md">Guia de instalação</a> ·
  <a href="https://equipworks.org">EquipWorks</a>
</p>

[![CI](https://img.shields.io/github/actions/workflow/status/EquipWorks/church4christ/ci.yml?branch=main&label=CI&labelColor=143c35)](https://github.com/EquipWorks/church4christ/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/EquipWorks/church4christ?label=release&labelColor=143c35&color=317c67)](https://github.com/EquipWorks/church4christ/releases)
[![License: GPL v3](https://img.shields.io/badge/license-GPL--3.0-317c67?labelColor=143c35)](LICENSE)
[![13 languages](https://img.shields.io/badge/languages-13-317c67?labelColor=143c35)](docs/i18n.md)
[![Built with Astro](https://img.shields.io/badge/built%20with-Astro-416889?labelColor=143c35)](https://astro.build/)
[![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-416889?labelColor=143c35)](https://workers.cloudflare.com/)

*Esta é uma adaptação para português europeu do [README.md](README.md), a versão oficial em inglês. Feita com auxílio de IA a partir do texto brasileiro; precisa de revisão de um falante nativo de Portugal.*

**Um sistema de gestão de igrejas (ChMS) e CMS para igrejas de código aberto, concebido
para a era da IA, com um site multilingue em 13 idiomas de interface, incluindo inglês e chinês. Uma alternativa modular e auto-alojada ao Planning Center
para igrejas pequenas e médias, comunidades de fé e organizações sem fins lucrativos, construída sobre Astro
e Cloudflare Workers.**

Pessoas e famílias, grupos, escalas de voluntários, check-in infantil, presença,
acompanhamento de visitantes, cuidado em oração, mensagens, boletins, eventos e, opcionalmente, um portal
do membro, um registo de contribuições e inscrição em eventos, tudo numa única base de código que pode ler, alterar
e hospedar por conta própria.

[![Assista ao vídeo promocional Built Around Your Ministry](https://church4christ.yunfei-song.com/C4C-modular-Poster.jpg)](https://church4christ.yunfei-song.com/C4C-modular-Voice.mp4)

Assista a **[Built Around Your Ministry](https://church4christ.yunfei-song.com/C4C-modular-Voice.mp4)**,
o vídeo promocional do site de demonstração (MP4).

**Comece aqui: [Configuração para pessoas e agentes de IA](docs/setup.md).** Execute `npm run onboard`
para escolher a identidade da sua organização, as cores, o logótipo e os primeiros recursos numa página local
do navegador e, em seguida, passe as preferências guardadas para o instalador existente. Agentes de programação começam pelo
[AGENTS.md](AGENTS.md); o Claude também lê o [CLAUDE.md](CLAUDE.md).

O Church4Christ combina um site público multilingue com um sistema de administração para conteúdo,
cuidado em oração, escalas de voluntários, pessoas e famílias. Módulos opcionais acrescentam um
portal do membro e outros fluxos de trabalho de gestão da igreja. O projeto busca reduzir o
custo inicial e o de manutenção contínua de uma implementação personalizada, mantendo o
código e a configuração de implementação à disposição de quem o opera.

A **versão atual do código-fonte é a 1.9**. O Church4Christ é uma base de código aberto,
não um serviço gerido pronto para uso. A avaliação local é gratuita e algumas implementações
podem caber nas quotas gratuitas dos fornecedores, mas alojamento de produção,
e-mail, bases de dados, domínios, backups e outros serviços podem gerar cobranças consoante a
configuração e o uso. Veja [Perfis de implementação e custos](#perfis-de-implementação-e-custos)
antes de escolher uma configuração de produção.

|  |  |  |
|---|---|---|
| ![A página inicial em inglês](docs/images/public/home-en.png) | ![A página inicial em chinês](docs/images/public/home-zh.png) | ![O quadro do mural de oração](docs/images/admin/prayer-wall.png) |
| ![A matriz de escalas de voluntários](docs/images/serve/matrix.png) | ![O tema Midnight](docs/images/themes/home-midnight-dark.png) | ![O painel do Portal do Membro](docs/images/portal/dashboard.png) |
| ![O curso Génesis 1 em inglês para o aluno](docs/images/learning/genesis-1-en.png) | ![O curso Génesis 1 em chinês para o aluno](docs/images/learning/genesis-1-zh.png) | ![A página de administração de fornecedores do Learning](docs/images/learning/admin-overview.png) |

**Um espaço de trabalho próprio para cada módulo principal.** O design Sanctuary, que vem por predefinição,
combina superfícies em marfim quente e navegação em verde-floresta com layouts adequados a cada tarefa:
editores de publicação com pré-visualizações locais, registos de pessoas e famílias, filas de cuidado,
matrizes de escala, check-in infantil otimizado para ecrãs sensíveis ao toque, leitores de cursos e livros de caixa
financeiros. Os menus públicos, de membros, de líderes e de administradores acompanham os módulos ativados
e as permissões de cada pessoa. Harvest e Midnight continuam disponíveis, com modos claro e
escuro. Veja o [inventário de design dos 21 módulos](docs/design/module-coverage.md).

As capturas de ecrã usam o conteúdo de demonstração fictício do repositório. Na primeira configuração, pode
incluir esses exemplos ou começar sem eles; as duas opções mantêm os mesmos layouts,
o mesmo tema e as mesmas imagens predefinidas incluídas. As páginas em inglês usam interface e textos de demonstração em inglês;
as páginas em chinês aceitam conteúdo em chinês e bilingue. As 29 capturas de ecrã da interface foram
refeitas a partir da aplicação em execução; veja o [inventário de capturas e o comando de
regeneração](docs/design/readme-screenshot-inventory.md).

**Navegação agrupada.** Um site com tudo ativado reúne as suas páginas públicas em
Boas-vindas, Explorar, Conectar e Participar. Os links integrados ficam no grupo do seu público,
enquanto páginas personalizadas e links externos aparecem em Mais. A ordem guardada em
Admin → Navegação é preservada dentro de cada grupo, e os grupos vazios desaparecem.

![O menu Conectar com os seus próprios links e uma imagem da comunidade](docs/images/public/grouped-navigation.png)

Treze idiomas de interface estão incluídos: inglês e chinês, além de espanhol, português de Portugal, português do Brasil,
francês, alemão, japonês, coreano, malaio, indonésio, vietnamita e hindi. Cada
igreja escolhe quais idiomas o seu site oferece e um idioma predefinido durante a configuração ou depois em
Definições → Idiomas. As onze traduções mais recentes foram feitas com auxílio de IA; correções de falantes
nativos são bem-vindas. Três temas prontos e um ponto de partida modular para personalização
adicional também estão incluídos.

---

## Para quem é?

O Church4Christ é destinado a igrejas pequenas e médias, comunidades de fé e organizações sem fins lucrativos —
especialmente congregações multilingues e de imigrantes — que precisam de um site público e de uma
base personalizável para a gestão da igreja. Funciona melhor quando um membro da equipa, um voluntário
ou um parceiro de implementação com bons conhecimentos técnicos pode assumir a implementação e a manutenção. Uma
plataforma gerida pode ser mais adequada se a organização preferir que o fornecedor cuide da configuração,
do suporte, das atualizações e da responsabilidade operacional, em vez da personalização no nível do código-fonte.

## Como se compara esta abordagem?

Categorias de produto diferentes atendem a necessidades diferentes, e os termos dos fornecedores variam. Esta tabela
compara modelos de operação, sem prometer preços, portabilidade ou direitos sobre os dados que valham em todos os casos.

| | **Church4Christ** | **CMS com plugins de gestão própria** | **Construtor de sites alojado** | **Plataforma de igreja gerida** |
|---|---|---|---|---|
| **Uso principal** | Site multilingue personalizado e fluxos de trabalho modulares da igreja | Site de conteúdo extensível montado com plugins | Site público gerido pelo fornecedor | Fluxos de trabalho da igreja geridos pelo fornecedor |
| **Modelo de custo** | Uso de infraestrutura e serviços; alguns perfis podem caber nas quotas gratuitas | Alojamento, extensões e manutenção | Assinatura e complementos | Assinatura, muitas vezes por plano ou módulo |
| **Personalização** | Alterações no nível do código-fonte e módulos opcionais | Temas, plugins e alterações no código-fonte, quando disponíveis | Modelos e extensões com suporte do fornecedor | Configuração e integrações com suporte do fornecedor |
| **Operação** | A sua equipa ou um parceiro de implementação implementa, atualiza, monitoriza e faz backup | A sua equipa ou o alojamento cuida do núcleo e dos plugins | O fornecedor gere a maior parte da operação da plataforma | O fornecedor gere a maior parte da operação da plataforma |
| **Portabilidade** | O acesso ao código e à base de dados permite migrar, mas a migração é manual | Depende do alojamento, dos plugins e dos formatos | Depende das exportações e dos termos do fornecedor | Depende das exportações, das APIs e dos termos do fornecedor |
| **Ponto de partida de idiomas** | Treze idiomas de interface incluídos; cada igreja escolhe o seu conjunto | Depende das extensões escolhidas | Depende do serviço e do plano | Depende do serviço e do plano |

**Limitações e contrapartidas.** O Church4Christ é otimizado para Cloudflare Workers e os seus bindings;
migrar para outra stack de alojamento é possível como trabalho no código-fonte, mas não é um caminho de um clique com suporte.
Também não há migração automatizada de conteúdo do D1 para o Supabase. As páginas integradas são definidas
pelos temas, enquanto a edição com arrastar e largar só se aplica às páginas personalizadas. O projeto
tem versões, mas quem o adota deve esperar trabalho de implementação e atualizações revistas com cuidado.

Operar o projeto também significa mantê-lo. O seu responsável técnico continua responsável
pelas atualizações de dependências, pela revisão e configuração de segurança, pela monitorização, pelos backups e testes
de restauração, e pela implementação de correções. A arquitetura reduz parte do trabalho de infraestrutura, mas
não elimina a manutenção de segurança nem a operacional. Veja
[**`docs/why-this-stack.md`**](docs/why-this-stack.md) para conhecer as razões do design.

## Procura uma alternativa de código aberto ao Planning Center?

Muitas igrejas que procuram uma alternativa gratuita ou auto-alojada ao Planning Center,
Breeze, Church Community Builder ou a software de gestão de igrejas alojado semelhante querem duas
coisas: controlo sobre os próprios dados e um site que partilhe os mesmos registos.
O Church4Christ cobre boa parte da gestão quotidiana da igreja numa única aplicação
auto-alojada:

| Necessidade comum de um ChMS | Church4Christ |
|---|---|
| Diretório de pessoas e famílias | [Pessoas e famílias](docs/features/people-households.md) com importação de CSV, mapeamentos guardados de colunas de origem e exportação |
| Pequenos grupos | [Grupos](docs/features/groups.md) com diretório público, pedidos de participação, eventos e presença |
| Escalas de voluntários | [Escalas de voluntários](docs/features/volunteer-serve.md) com matriz mensal e confirmação por e-mail, sem precisar de início de sessão |
| Planeamento de cultos | [Roteiros, ensaios, disponibilidade e calendários](docs/features/service-planning.md) para cultos e eventos |
| Check-in infantil | [Check-in em totem](docs/features/children-checkin.md) com gráficos de presença e códigos de retirada opcionais |
| Presença e envolvimento | [Presença nos cultos](docs/features/service-attendance.md) e [pontuações de atividade](docs/features/activity-score.md) |
| Acompanhamento de visitantes e cuidado | [Fila de visitantes](docs/features/newcomers.md), [mural de oração](docs/features/prayer-wall.md) e [fluxos de trabalho da comunidade](docs/features/community-workflows.md) |
| Site da igreja e CMS | [Site público, temas, mensagens, boletins e editor de páginas](docs/features/public-site-and-themes.md) |
| Avisos e mensagens de texto | [Avisos por e-mail e mensagem de texto](docs/features/announcements.md) com estimativa de custo, e [SMS ou WhatsApp](docs/sms.md) via Twilio, Brevo ou Meta |
| Autoatendimento para membros | [Portal do membro](docs/features/member-portal.md) (família, grupos, oração; corre em D1 ou Supabase) |
| Vários campi | [Multicampus](docs/features/multi-campus.md) com dados e funções isolados por campus |

**Migração gradual a partir do Planning Center.** Uma
[sincronização do Planning Center People](docs/deploy.md#9-optional-configure-planning-center-synchronization)
opcional e só de leitura vincula os registos de pessoas do Planning Center às pessoas já existentes no Church4Christ e envia
as correspondências ambíguas para revisão humana, de modo que os dois sistemas possam funcionar lado a lado durante a
transição. As pessoas são trazidas com o importador de CSV e os seus mapeamentos de colunas reutilizáveis,
ou com o plugin `planning-center-import` para Claude Code e OpenAI Codex, que conecta o servidor MCP oficial
do Planning Center e prepara os ficheiros de importação; veja
[Tirar as pessoas do Planning Center](docs/planning-center-mcp.md).

### Importar pessoas com o plugin do Planning Center

O plugin `planning-center-import` para Claude Code e OpenAI Codex traz o registo de pessoas
sem planilhas montadas à mão.

- **O que ele faz.** Regista o servidor MCP oficial do Planning Center
  (`https://mcp.planningcenteronline.com/mcp`) e adiciona a skill `import-people`. O assistente lê
  pessoas e famílias, guardada cada resposta no seu computador e executa
  `npm run planning-center:convert`. Isso gera ficheiros de importação já validados pelas regras da importação,
  uma lista dos registos ignorados com os motivos e um relatório que contém apenas contagens. É o utilizador que envia os ficheiros
  em **Admin → People → Import**. Selecione todos os ficheiros `people-*.csv` de uma vez e, em seguida,
  faça a pré-visualização e confirme cada ficheiro, um de cada vez. Se parar no meio, retome apenas com os ficheiros restantes.
  Para uma conversão posterior, descarregue a exportação atual de People (até 30.000 linhas), descompacte qualquer
  ZIP de várias partes em `.church/imports/planning-center/existing/` e siga
  [Importar de novo](docs/planning-center-mcp.md#importing-again) para excluir os e-mails já conhecidos.
- **Acesso.** Quando a ferramenta o pedir, inicie sessão no Planning Center no navegador com a sua própria
  conta. O plugin pede apenas acesso de leitura a People e não guarda credenciais.
- **Para onde vão os dados.** Tudo fica em `.church/imports/planning-center/` na sua
  cópia local, que o Git ignora. Nada é enviado a este repositório, e nada chega a um site até que
  se envia um ficheiro. Nomes e contactos passam pelo seu fornecedor de IA, por isso confirme antes a
  política da sua igreja e a configuração de treino de modelos do fornecedor.
- **Limites.** Apenas pessoas e famílias. A importação cria pessoas; ela não atualiza nem funde
  registos. Foi testado com uma conta real do Planning Center, mas ainda não foi migrado um registo inteiro
  a partir de uma, e o próprio Planning Center chama o seu servidor MCP experimental.

```sh
# Claude Code: install, then run /planning-center-import:import-people in your checkout
claude plugin marketplace add EquipWorks/church4christ
claude plugin install planning-center-import@church4christ

# OpenAI Codex: install and sign in, then type $ and choose planning-center-import:import-people
codex plugin marketplace add EquipWorks/church4christ
codex plugin add planning-center-import@church4christ
codex mcp login planning-center
```

Dentro do Claude Code, `/plugin install planning-center-import --marketplace EquipWorks/church4christ`
faz o mesmo. O procedimento completo, o mapeamento de campos e as regras de privacidade estão em
[Tirar as pessoas do Planning Center](docs/planning-center-mcp.md) (em inglês).

**O que ele ainda não substitui.** Não há aplicação móvel nativa (os membros usam o
[app dos membros instalável](docs/features/member-app.md)), nem troca de mensagens de texto nos dois sentidos, nem
biblioteca de músicas ou planeamento de louvor (o Service Planning cobre roteiros e
ensaios). As contribuições online pelo Stripe (cartões e débitos bancários)
funcionam em modo de teste até que conclua a lista de verificação de entrada em produção; a inscrição paga em eventos
usa o mesmo modo do Stripe. O módulo de contribuições também regista cheques e dinheiro num livro de caixa
offline e gera extratos anuais de contribuições. O Church4Christ é uma base que a sua equipa opera e mantém, não um
serviço alojado com suporte do fornecedor.

Planning Center e os restantes nomes de produtos acima são marcas registadas dos respetivos
proprietários. O Church4Christ é um projeto independente e não é afiliado a eles.

---

## Precisa de apenas uma parte?

Comece pequeno e cresça depois. Cada edição de recurso único instala este repositório com apenas
uma área ativada, usando a base de dados Cloudflare D1 predefinida:

| Se precisa de | Comece com | Predefinição |
|---|---|---|
| Um totem de check-in infantil | [church-checkin](https://github.com/EquipWorks/church-checkin) | `checkin` |
| Escalas de voluntários | [church-volunteer-scheduling](https://github.com/EquipWorks/church-volunteer-scheduling) | `volunteer-scheduling` |
| Gestão de pequenos grupos | [church-small-groups](https://github.com/EquipWorks/church-small-groups) | `small-groups` |
| Inscrições e check-in de eventos | [church-event-registration](https://github.com/EquipWorks/church-event-registration) | `event-registration` |
| Um site e CMS para a igreja | [church-website-cms](https://github.com/EquipWorks/church-website-cms) | `website` |

As edições não têm código separado, então não há nada extra para manter. Também pode
ignorá-las e executar `npm run onboard -- --preset checkin` aqui. Ative mais recursos a qualquer momento
em **Definições → Módulos**. Veja as [edições de recurso único](docs/editions.md).

---

## Configurar com um assistente de IA

Pessoas e agentes partilham a mesma configuração inicial no navegador, o mesmo instalador, o mesmo catálogo de recursos e as mesmas
verificações de prontidão. O [AGENTS.md](AGENTS.md) e o [CLAUDE.md](CLAUDE.md) instruem o assistente a inspecionar
primeiro a instalação, a executar `npm run onboard` numa configuração nova sem preferências
e a deixar que preencha o formulário. As suas respostas ficam no ficheiro
`.church/preferences.json`, ignorado pelo Git; as sessões seguintes leem esse ficheiro para respeitar a sua identidade, a sua marca
e os recursos escolhidos. O [guia de configuração](docs/setup.md) inclui os comandos e os passos de recuperação.
Inicie um assistente com:

> "Leia o AGENTS.md e o docs/setup.md. Inicie a configuração inicial no navegador para que eu escolha a marca
> da nossa organização e os primeiros recursos. Use as minhas preferências guardadas para montar uma
> pré-visualização local, verifique as páginas do site e de administração e depois informe a URL e as verificações pendentes."

Não precisa de fazer cada alteração à mão. Este repositório é organizado para que um assistente de programação
com IA possa seguir os guias em linguagem simples em [`docs/features/`](docs/features/) e
trabalhar com ampla cobertura de testes automatizados. Isso pode reduzir o esforço de personalização e
manutenção, mas um mantenedor ainda precisa de rever as alterações, executar os testes
relevantes e implantá-las de forma deliberada.

A ideia: abra este projeto com um assistente de IA, descreva o que quer em linguagem
natural e deixe que ele faça a edição. Alguns exemplos reais que pode colar:

> "Leia `docs/features/public-site-and-themes.md`, depois mude nossa cor principal para
> azul-royal e mostre a página inicial."

> "Adicione o idioma italiano (`it`) seguindo `docs/i18n.md`."

> "Siga o docs/setup.md para configurar nossa igreja sem conteúdo de demonstração. Mostre o plano de
> configuração e os resultados de prontidão e depois prepare a implementação usando o docs/deploy.md."

O mesmo fluxo de trabalho ajuda na manutenção: descreva uma alteração, inspecione o diff proposto,
teste localmente e implemente apenas depois de rever o resultado. A ajuda da IA
não substitui decisões de segurança, backups, testes em produção nem a responsabilidade operacional.

---

## A nossa missão

**Reduzir o custo e o esforço de começar com um sistema de gestão de igrejas personalizado e um
site multilingue.** O Church4Christ oferece uma base modular e testada que uma igreja ou um
parceiro de implementação pode adaptar em vez de começar do zero. Ele não promete um
serviço de produção sem assinatura ou sem orçamento: as escolhas de infraestrutura, e-mail, base de dados,
domínio, suporte e manutenção determinam o custo real de operação.

---

## O que há dentro

Cada recurso tem o seu próprio guia em linguagem simples. Comece por qualquer um destes:

![O site público, a administração da equipa e o Portal do Membro ligam-se através de um Worker Astro partilhado, uma base de dados D1 ou Supabase, multimédia no R2 e uma plataforma de e-mail](docs/images/diagrams/product-overview.png)

| | Recurso | O que faz |
|---|---|---|
| [![](docs/images/public/home-en.png)](docs/features/public-site-and-themes.md) | **[Site público e temas](docs/features/public-site-and-themes.md)** | A porta de entrada da sua igreja — início, mensagens, eventos, equipa — num de três temas prontos. |
| [![](docs/images/admin/dashboard.png)](docs/features/cms-admin.md) | **[A área de administração](docs/features/cms-admin.md)** | Login sem palavra-passe, funções e restauração com um clique para o conteúdo editorial versionado que a suporta. |
| [![](docs/images/admin/person-permissions.png)](docs/features/admin-permissions.md) | **[Permissões de administração](docs/features/admin-permissions.md)** | Dê a cada administrador apenas as áreas de que ele precisa — o mural de oração e o diretório de membros vêm incluídos, o restante por escolha. |
| [![](docs/images/admin/campuses-overview.png)](docs/features/multi-campus.md) | **[Multicampus](docs/features/multi-campus.md)** | Faça a gestão de vários campi num único backend, com dados, configurações, recursos e funções locais isolados por campus; apenas o superadministrador vê todos os campi. |
| [![](docs/images/admin/bulletin-editor.png)](docs/features/bulletins.md) | **[Boletins semanais](docs/features/bulletins.md)** | Monte o boletim do culto de domingo e programe a publicação automática. |
| [![](docs/images/public/sermons.png)](docs/features/sermons.md) | **[Ficheiro de mensagens](docs/features/sermons.md)** | Cole um link do YouTube e tenha uma biblioteca de mensagens anteriores organizada por ano e de carregamento rápido. |
| [![](docs/images/admin/prayer-wall.png)](docs/features/prayer-wall.md) | **[Mural de oração](docs/features/prayer-wall.md)** | Receba pedidos de oração e acompanhe-os num quadro simples, de forma privada. |
| [![](docs/images/serve/matrix.png)](docs/features/volunteer-serve.md) | **[Escalas de voluntários](docs/features/volunteer-serve.md)** | Planeie um mês de serviço numa única visão; os voluntários confirmam por e-mail, sem início de sessão. |
| [![](docs/images/admin/people-export.png)](docs/features/people-households.md) | **[Pessoas e famílias](docs/features/people-households.md)** | Perfis e famílias, além de exportação CSV canônica apenas para criação e mapeamento reutilizável de colunas de origem para migrações. |
| [![](docs/images/identity/merge-review-queue.jpg)](docs/features/member-identity.md) | **[Segurança de identidade de membros](docs/features/member-identity.md)** | Identidade vinculada a comprovação em Contribuições, Inscrições, Grupos, Equipas, Visitantes e importações; duplicados ambíguos vão para revisão em vez de serem fundidos apenas pelo nome, com aprovação vinculada a OTP e uma reversão protegida de 24 horas. Ainda não é possível fundir dois perfis. |
| [![](docs/images/groups/member-checklist.png)](docs/features/groups.md) | **[Grupos](docs/features/groups.md)** | Pequenos grupos com diretório público, lista de verificação de membros, pedidos de participação, eventos e presença por pessoa por link de e-mail. |
| [![](docs/images/admin/children-dashboard.png)](docs/features/children-checkin.md) | **[Check-in infantil](docs/features/children-checkin.md)** | Um quiosque sensível ao toque em que os pais fazem o check-in das crianças, além de gráficos semanais de presença. A sua igreja escolhe: registar a recolha com um código ou **Apenas check-in**. |
| [![](docs/images/admin/attendance-report.png)](docs/features/service-attendance.md) | **[Presença nos cultos](docs/features/service-attendance.md)** | Registe totais agregados de adultos, obtenha totais opcionais de crianças a partir dos check-ins, corrija o histórico e descarregue relatórios CSV sem identidades. |
| [![](docs/images/admin/newcomers-queue.png)](docs/features/newcomers.md) | **[Acompanhamento de visitantes](docs/features/newcomers.md)** | Receba cartões públicos bilingues com consentimento, faça a triagem de uma fila da equipa com âmbito limitado e encaminhe correspondências exatas para Pessoas sem divulgar anotações ou respostas. |
| [![](docs/images/admin/onboarding.png)](docs/features/onboarding-readiness.md) | **[Prontidão para o lançamento](docs/features/onboarding-readiness.md)** | Uma lista de verificação bilingue partilhada pela configuração, pelo doctor e por cada administrador real, com confirmações do superadministrador para verificações manuais. |
|  | **[Planeamento de cultos](docs/features/service-planning.md)** | Planeie um roteiro cronometrado, ensaios com as pessoas escaladas, disponibilidade dos membros, a procura de um horário em comum, calendários e e-mail automático. |
|  | **[Pontuação de atividade](docs/features/activity-score.md)** | Combine atividades selecionadas ligadas a pessoas em pontuações de membros explicáveis e num resumo de envolvimento de toda a igreja. |
| [![](docs/images/learning/genesis-1-en.png)](docs/features/learning.md) | **[Cursos](docs/features/learning.md)** | Continue a escola bíblica dominical e o discipulado entre os encontros com vídeos bilingues, ficheiros, tarefas, questionários e estado sincronizado com o fornecedor. |
| [![](docs/images/admin/page-builder.png)](docs/features/page-builder.md) | **[Editor de páginas](docs/features/page-builder.md)** | Monte as suas próprias páginas personalizadas arrastando e largando — multilingues, sempre no tema, e as páginas publicadas carregam sem nenhum JavaScript. Opcional; desativá-lo nunca estraga uma página que já criou. |
| [![](docs/images/admin/giving.png)](docs/features/giving.md) | **[Contribuições](docs/features/giving.md)** | Implementado: contribuições online pelo Stripe (modo de teste por predefinição, em modo real após a lista de verificação de entrada em produção), um livro de caixa offline para cheques e dinheiro e extratos anuais de contribuições. |
| [![](docs/images/admin/registration.png)](docs/features/registration.md) | **[Inscrições](docs/features/registration.md)** | Implementado: inscrição gratuita em eventos no D1 ou no Supabase, perguntas personalizadas, lista de espera, etapas do evento e exportação da lista de participantes, além de pagamento pelo Stripe no Supabase, no mesmo modo do Stripe das Contribuições (verifique com uma pequena inscrição real antes de depender dele). |
|  | **[Logística de eventos](docs/features/event-logistics.md)** | Complemento opcional das Inscrições: coloque as pessoas em quartos, distribua-as em mesas com uma pré-visualização da Distribuição automática, separe-as em pequenos grupos e imprima listas de quartos, placas de porta e cartões de mesa. |
|  | **[Promessas de fé](docs/features/pledges.md)** | Opcional: conduza uma campanha de promessas de fé com pré-visualização do plano em tempo real, um código para complementar uma promessa, e-mails de confirmação, registo de cartões em papel, progresso da meta e exportação CSV. Com as Contribuições ativadas, vincule um fundo para acompanhar o que cada família realmente contribuiu. |
|  | **[Missões](docs/features/missions.md)** | Opcional: mostre as viagens missionárias num mapa-múndi com filtro por ano, uma linha do tempo e uma página de história para cada viagem, com uma forma de listar viagens sensíveis sem marcador no mapa. Com as Contribuições ativadas, uma viagem pode receber ofertas no seu próprio fundo. |
|  | **[Avisos por e-mail e mensagem de texto](docs/features/announcements.md)** | Opcional: envie um aviso por e-mail, mensagem de texto (SMS ou WhatsApp via [Twilio, Brevo ou Meta](docs/sms.md)) ou ambos, com indicação prévia do número de destinatários e da estimativa de custo. Escolha quais notificações podem ir por mensagem de texto e aplique a sua identidade visual a cada e-mail e mensagem, com as suas cores, logótipo, rodapé ou modelo HTML. |
| [![](docs/images/portal/member-opportunities.png)](docs/features/member-portal.md) | **[Portal do membro](docs/features/member-portal.md)** | Um único centro com início de sessão para a participação atual e as oportunidades abertas, além de perfis de família, eventos, serviço, calendário, contribuições e oração com âmbito limitado. |
| [![](docs/images/public/home-zh.png)](docs/features/i18n.md) | **[Treze idiomas](docs/features/i18n.md)** | Escolha entre 13 idiomas de interface por site, com inglês como alternativa e conversão com um clique de chinês simplificado para tradicional. |
| [![](docs/images/admin/email-tab.png)](docs/features/email-automation.md) | **[E-mail e automação](docs/features/email-automation.md)** | Links de início de sessão, lembretes e resumos, com registo local e uma configuração de produção compatível com planos pagos. |
| [![](docs/images/admin/settings-modules.png)](docs/features/modules.md) | **[Módulos](docs/features/modules.md)** | Desative os recursos que não usa; nada é eliminado, e pode reativá-los quando quiser. |

**Escolha os seus módulos.** A maioria dos recursos opcionais são **módulos** que pode desativar
num único painel em Definições — boletins, mensagens, o mural de oração, escalas de voluntários
e mais. As instalações novas gravam cada configuração de módulo de forma explícita a partir da seleção de configuração;
a demonstração Full Church instala os 26 e ativa 21 (Service Planning, Event Logistics, Pledges, Missions e Announcements começam desativados e são ativados em Definições). Apenas em instalações antigas, as linhas de módulos ausentes mantêm
o comportamento legado de ativado por predefinição. Uma igreja que quer apenas horários de culto e mensagens pode ocultar
o resto com um clique: as páginas, os links e os e-mails do módulo desaparecem juntos, e nada
é eliminado. Veja [**`docs/features/modules.md`**](docs/features/modules.md).

| Key | English | 中文 | Required database |
|---|---|---|---|
| `bulletins` | Bulletins | 周报 | Either |
| `sermons` | Sermons | 讲道 | Either |
| `prayer-sheets` | Prayer Sheets | 祷告单 | Either |
| `prayer-wall` | Prayer Wall | 祷告墙 | Either |
| `events` | Events | 活动 | Either |
| `serve` | Volunteer Scheduling | 服事排班 | Either |
| `gifts` | Spiritual Gifts | 恩赐探索 | Either |
| `testimonies` | Testimonies | 见证 | Either |
| `articles` | Articles | 文章 | Either |
| `fellowships` | Fellowships | 团契 | Either |
| `groups` | Groups | 小组 | Either |
| `people` | People & Households | 会友与家庭 | Either |
| `children` | Children Check-in | 儿童报到 | Either |
| `attendance` | Service Attendance | 崇拜出席 | Either |
| `newcomers` | Newcomer Follow-up | 新朋友跟进 | Either |
| `activity-score` | Activity Score | 活跃度评分 | Either |
| `page-builder` | Page Builder | 页面编辑器 | Either |
| `portal` | Member Portal | 会友平台 | Either |
| `giving` | Giving | 奉献 | Supabase |
| `registration` | Registration | 活动报名 | Either |
| `learning` | Learning | 学习 | Either |
| `planning` | Service Planning | 服事流程 | Either |
| `event-logistics` | Event Logistics | 活动后勤 | Either |
| `pledges` | Pledges | 认献 | Either |
| `missions` | Missions | 宣教 | Either |
| `announcements` | Announcements | 公告通知 | Either |

### Gestão da comunidade e fluxos de trabalho

Os campi podem gerir diretamente os grupos e o acompanhamento dos membros. As comunhões opcionais acrescentam uma camada comunitária com participação independente e grupos subordinados. Os fluxos de trabalho reutilizáveis oferecem passos atribuídos, prazos, acompanhamento da conclusão e lembretes por e-mail da Cloudflare. Veja o [guia de fluxos de trabalho da comunidade](docs/features/community-workflows.md) para configuração, permissões e controlos de envio.

### Cursos além do domingo

A versão 1.1 acrescenta o módulo opcional **Cursos** para a escola bíblica dominical,
o discipulado e outros ministérios que continuam entre os encontros. Os alunos têm
uma visão de curso bilingue e com privacidade delimitada para vídeos não listados do YouTube, ficheiros,
tarefas e questionários. A entrega continua a ser da responsabilidade do fornecedor: o site
direciona os alunos ao fornecedor configurado em vez de recolher ele próprio tarefas,
respostas, comentários, notas ou o conteúdo dos ficheiros.

Os administradores podem ligar o Google Classroom pelas suas APIs oficiais ou por um derivado
do Church4Christ Canvas operado separadamente. O mapeamento de cursos, as credenciais OAuth cifradas, as notificações assinadas do fornecedor, a sincronização manual e a reconciliação
agendada e limitada alimentam apenas os metadados de atividade de que o Church4Christ precisa.

![O Google Classroom e o Church4Christ Canvas alimentam metadados de cursos com privacidade delimitada na experiência bilingue do aluno](docs/images/learning/learning-flow.png)

| Visão do aluno em inglês | Visão do aluno em chinês | Administração do fornecedor |
|---|---|---|
| [![Curso Génesis 1 em inglês](docs/images/learning/genesis-1-en.png)](docs/images/learning/genesis-1-en.png) | [![Curso Génesis 1 em chinês](docs/images/learning/genesis-1-zh.png)](docs/images/learning/genesis-1-zh.png) | [![Administração da conexão com o Google Classroom e o Canvas](docs/images/learning/admin-overview.png)](docs/images/learning/admin-overview.png) |

Veja o **[guia do recurso Cursos](docs/features/learning.md)** para a configuração
do fornecedor, os limites de privacidade, os orçamentos de sincronização, a demonstração de Génesis 1 e os
requisitos separados de operação do Canvas e de código-fonte correspondente.

### Um espaço para os seus membros

O **Portal do Membro** opcional transforma os registos que a sua igreja já mantém numa
experiência útil com início de sessão. A sua página de oportunidades mostra num só lugar todas as formas ativadas de
aprender, pertencer e servir: tanto os grupos, as turmas e as equipas já
ligados ao membro quanto as oportunidades abertas para participar ou se candidatar. Os membros
também podem atualizar os dados da família, ver as suas contribuições, inscrever-se em eventos, rever os seus compromissos
de serviço, assinar um calendário pessoal e partilhar orações com âmbito limitado. Ele usa os mesmos
links de início de sessão sem palavra-passe do resto do Church4Christ — sem conta nova nem palavra-passe
para lembrar.

![A participação atual de um membro e as oportunidades abertas numa única página](docs/images/portal/member-opportunities.png)

Os membros também podem usar o **app dos membros** em `/app`: uma versão do site pensada para o telemóvel,
com os separadores Início, Eventos, Grupos e Contribuições, que eles abrem no navegador e adicionam ao ecrã
inicial, sem loja de aplicações. Os administradores escolhem os separadores em **Definições → App dos membros**. Veja
[**`docs/features/member-app.md`**](docs/features/member-app.md).

Os líderes de ministérios, grupos, escola bíblica dominical e equipas de serviço têm um painel com âmbito limitado aos seus recursos em
`/<locale>/manage`. O início de sessão da aplicação da igreja protege-o, e cada operação verifica
a autoridade do líder sobre aquele recurso específico. Assim, o Cloudflare Zero Trust pode ficar
limitado à área `/admin` completa.

![Um líder vê apenas os ministérios, grupos, turmas e equipas de serviço atribuídos a ele](docs/images/portal/leader-panel.png)

![Fluxo de descoberta de oportunidades para membros e de administração de líderes limitada aos seus recursos](docs/images/diagrams/member-opportunity-workflow.png)

O portal funciona tanto no backend D1 predefinido como no backend opcional **Supabase (Postgres)**.
Famílias, grupos, ficheiros protegidos de grupos e a moderação de orações da igreja, do grupo e privadas
funcionam no D1. As orações no âmbito de evento, os administradores de eventos e "As minhas inscrições"
precisam de Inscrições, que funciona no D1 para eventos gratuitos depois de ativado. Saiba mais em
[**`docs/features/member-portal.md`**](docs/features/member-portal.md).

---

## Experimente em 5 minutos (no seu próprio computador)

Pode executar o site localmente, com conteúdo de exemplo fictício opcional, antes de escolher uma
implementação. Precisa de ter o [Node.js](https://nodejs.org/) 26.14.0 ou mais recente instalado. A integração
no navegador recomenda **Website + Community** com **Cloudflare D1** para o primeiro lançamento.

![A configuração divide-se a partir da avaliação local ou da implementação para as predefinições Website e Community com D1 ou a predefinição Full Church com Supabase; o e-mail de produção é opcional e o Stripe começa em modo de teste](docs/images/diagrams/setup-paths-overview.png)

```bash
# 1. Get the code and install it
git clone https://github.com/EquipWorks/church4christ.git
cd church4christ
npm ci

# 2. Open the local browser form, complete it, and save your preferences
npm run onboard

# 3. Review the plan, then initialize with those same preferences
node scripts/setup/index.mjs --preferences .church/preferences.json --yes --dry-run --json
node scripts/setup/index.mjs --preferences .church/preferences.json --yes --json

# 4. For D1, start it (always follow the exact handoff setup prints)
npm run dev
```

O formulário pergunta se é uma igreja, uma organização sem fins lucrativos ou um campus e coleta o nome,
o lema, o endereço, o fuso horário, as cores primária e secundária, um logo opcional em PNG/JPEG/WebP
(de até 2 MiB), o idioma, o primeiro administrador e a escolha de conteúdo de demonstração. Marque apenas os
recursos de que precisa.
A seleção recomendada usa o D1 como base de dados; a aplicação continua a correr nos
Cloudflare Workers e guarda os ficheiros multimédia no R2. **Contribuições e Inscrições pagas**
são opções avançadas que exigem a troca explícita para um PostgreSQL compatível com o Supabase.

Ao guardar, são gravados o `.church/preferences.json` e qualquer logo enviado em `.church/`, que o
Git ignora. Isso não cria bases de dados nem implementa um site. Execute `npm run onboard` novamente para
recarregar e editar as preferências guardadas. Mantenha o terminal em execução enquanto preenche o
formulário; interrompa-o com Ctrl+C ao terminar. Para abrir o endereço apresentado por si mesmo, use
`npm run onboard -- --no-open`; para escolher uma porta, acrescente `--port 4310`. O ponto de entrada direto
é `node scripts/onboard/index.mjs`. Veja [o guia de configuração](docs/setup.md) para saber o que o
instalador aplica e como os agentes usam as demais preferências.

Se instalar com `npm ci --ignore-scripts`, execute `npm run tokens` manualmente antes do
instalador ou do `npm run dev`.

Para o Supabase local, o handoff, em vez disso, exporta
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` no shell do host antes do
`npm run dev`; essa URL de conexão não deve ir no `.dev.vars`.

Durante a primeira configuração, escolha **Include demo content** ou **No demo content**. As duas opções mantêm o
mesmo design incluído, as mesmas imagens decorativas locais, os mesmos recursos ativados e as mesmas ferramentas de administração.
O conteúdo de demonstração acrescenta pessoas, mensagens, boletins, eventos, ministérios e outros
exemplos fictícios. A etapa de multimédia copia o pacote de imagens geradas de `seed/media/` para o R2 local.
Sem conteúdo de demonstração, são criados o esquema da base de dados, os valores operacionais predefinidos, as configurações da igreja, a seleção
de módulos e o primeiro administrador, sem registos de exemplo.

O ficheiro de preferências regista a escolha de conteúdo de demonstração do formulário. Para uma configuração com respostas
explícitas por CLI, passe `--demo-data` ou `--no-demo-data`; omitir os dois numa configuração não interativa mantém
a predefinição atual de não incluir demonstração. As opções não podem ser combinadas. Repetir a mesma
configuração preserva a escolha de conteúdo registada e os registos existentes. `--no-demo-data` não
limpa uma base de dados existente, e a configuração recusa-se a adicionar dados de demonstração sobre pessoas já existentes.
Use um espaço de trabalho e uma base de dados novos e separados para experimentar o outro modo inicial.

Abra o endereço que a configuração exibe (geralmente `http://localhost:4321`).

**Entrar na área de administração.** Não há palavra-passe. Na página de início de sessão, informe o
e-mail do primeiro administrador das suas respostas de configuração, repetido no handoff, e peça um
link. Como o e-mail local está configurado para ser impresso em vez de enviado, a **URL do link mágico aparece
direto no seu terminal**. Cole-a no navegador e pronto, já entrou. (Para testes locais mais rápidos,
a configuração grava esse mesmo endereço como `AUTH_DEV_BYPASS_EMAIL` no `.dev.vars`, o que
faz o início de sessão automaticamente. Remova essa linha para testar o fluxo real de início de sessão.)

Nos dois modos de conteúdo, a configuração cria ao mesmo tempo um novo administrador e a sua identidade de início de sessão
auditada. Reexecuções preservam a propriedade dos contactos existentes; elas não verificam
um e-mail existente nem restauram um acesso revogado. Se a configuração relatar um problema de identidade, conclua
o [fluxo de revisão ou recuperação de identidade](docs/features/member-identity.md) antes de executá-la de novo.

O comando `npm run setup`, apenas para terminal, continua disponível. A configuração oferece **Website** (8 módulos de
publicação focados), **Website + Community** (18 módulos; o Portal do Membro pode ser adicionado no D1) e
**Full Church** (os 26 módulos instalados, 21 ativados; Service Planning, Event Logistics, Pledges, Missions e Announcements são ativados separadamente). Contribuições
seleciona o Supabase automaticamente (as Inscrições gratuitas funcionam no D1); as seleções compatíveis com o D1 escolhem o D1, a menos que
substitua o backend explicitamente. Os requisitos de conta dependem do modo Local ou Deploy,
como detalhado abaixo. Para automação, passe todas as respostas com `--yes`; acrescente `--json` para obter um único resultado
legível por máquina. Para uma execução não interativa legível por pessoas, use as mesmas flags completas
com `npm run setup -- ... --yes` e omita `--json`. Para manter o stdout estritamente em JSON
pelo npm, use a forma silenciosa:

```bash
npm run --silent setup -- --mode local --preset website --site-slug my-church \
  --church-name "My Church" --locale en --admin-email admin@example.com \
  --admin-name "First Admin" --app-origin http://localhost:4321 \
  --email-from admin@example.com --demo-data --yes --json
```

---

## Perfis de implementação e custos

Estes são perfis de planeamento, não garantias de preço. Os preços abaixo estão atualizados em
**agosto de 2026**, estão sujeitos a mudança e devem ser confirmados nas páginas oficiais de preços indicadas antes da implementação.

| Perfil | Escopo incluído | Observações sobre custo e prontidão |
|---|---|---|
| **Avaliação local** | Módulos de site ou comunidade com D1 local; módulos completos com Postgres local compatível | Não há cobrança de serviço alojado para avaliar com D1 local. O utilizador fornece o computador, o tempo de desenvolvimento e quaisquer serviços externos opcionais. |
| **D1 site/comunidade** | Worker da Cloudflare, D1 e R2 para até 25 módulos compatíveis com D1 | Uma implementação modesta pode caber nas quotas gratuitas da Cloudflare. Tráfego, armazenamento, operações além das quotas, um domínio e outros serviços podem gerar custos; consulte os [preços do Workers](https://developers.cloudflare.com/workers/platform/pricing/). O e-mail de produção é separado. |
| **E-mail de produção** | Links de início de sessão, lembretes, pedidos e resumos transacionais para quaisquer destinatários | O repositório oferece suporte a uma configuração de e-mail da Cloudflare compatível com planos pagos. O envio a quaisquer destinatários exige o Workers Paid, atualmente com mínimo de **US$ 5/mês**, incluindo **3.000 e-mails**, e depois **US$ 0,35 por 1.000 e-mails**. Esses valores estão sujeitos a mudança; consulte os [preços do Cloudflare Email Service](https://developers.cloudflare.com/email-service/platform/pricing/). |
| **Supabase/módulos completos** | Implementação na Cloudflare mais Supabase/Postgres para os 21 módulos do Full Church, incluindo Portal do Membro, Contribuições e Inscrições | Os custos da Cloudflare continuam a aplicar-se, e o [plano do Supabase](https://supabase.com/pricing) escolhido pode acrescentar assinatura ou cobrança por uso. Em agosto de 2026, o Supabase Free não tem backups diários automáticos, e projetos Free com pouca atividade podem ser [pausados automaticamente](https://supabase.com/docs/guides/platform/free-project-pausing) consoante a atividade num período de sete dias. Em produção, faça dumps regulares da base de dados em local externo e ensaios de restauração, ou escolha um plano pago cujas [opções de backup](https://supabase.com/docs/guides/platform/backups) atendam aos seus requisitos de continuidade. Preços e políticas de serviço estão sujeitos a mudança. O Stripe começa em modo de teste; pagamentos reais são uma adesão explícita após a lista de verificação de entrada em produção em [`docs/supabase-setup.md`](docs/supabase-setup.md). |

As quotas gratuitas dos fornecedores podem ser úteis para avaliação ou para implementações modestas, mas
não são uma promessa de que um serviço de produção continuará gratuito. Reserve orçamento para a responsabilidade técnica,
a manutenção de dependências e de segurança, a monitorização, os backups, os testes de restauração e o crescimento
futuro de uso, além dos serviços listados acima.

---

## Pôr em produção

Novo nisso? Comece pelo [**`docs/cloudflare-setup.md`**](docs/cloudflare-setup.md) — um
guia em linguagem simples que explica o que é a Cloudflare, o modelo de custos e as duas
formas de pôr em produção (incluindo deixar um assistente de IA fazer isso por si). Quando quiser os
comandos exatos, o [**`docs/deploy.md`**](docs/deploy.md) é o passo a passo
completo.

Comece com `npm run setup`, escolha **Deploy** e responda às perguntas sobre recursos e sobre a igreja.
Ele cria ou importa os recursos necessários, grava a configuração gerada, aplica as
migrações, regista as 26 configurações de módulos e prepara o primeiro administrador. Depois passa
para `npm run deploy`. Execute `npm run doctor` para obter o relatório de prontidão schema-v2 e use
a lista de verificação sempre ativa em `/admin/onboarding` para as mesmas identidades de verificação estáveis.
Contribuições, Inscrições, Grupos, Equipas, Visitantes, importações e a integração opcional só de leitura com o Planning
Center partilham uma porta de identidade vinculada a comprovação e com revisão prévia. Ela nunca funde
pessoas automaticamente por nome ou por um contacto não verificado. Veja [Identidade de membros](docs/features/member-identity.md)
para o fluxo de trabalho, os controlos contra fraude, o limite atual de migração e a lacuna de verificação do fornecedor;
as regras de configuração e rotação de segredos continuam no [manual de implementação](docs/deploy.md#stable-identity-source-key).
A implementação é manual de propósito: a automação do repositório testa as alterações, mas não
as publica nem migra os dados de produção por si.

**A primeira implementação e as atualizações são operações diferentes.** A configuração guiada provisiona ou
importa recursos e prepara uma instalação revista. Não é uma atualização automática de um clique
para um site que já contém dados da igreja. Quem já opera um site deve começar pelo
[manual de atualização](docs/upgrade.md), fazer backup da base de dados, dos ficheiros multimédia do R2, da configuração e do inventário de
segredos, ensaiar num ambiente de staging e rever o [changelog `Unreleased`](CHANGELOG.md) antes de
aplicar migrações para a frente. Quem prepara uma versão deve seguir
o [processo de lançamento](docs/release-process.md).

**Escolher a sua base de dados.** Os 25 módulos compatíveis com D1 excluem
**Contribuições**, que exige Postgres, e as **Inscrições pagas**, que também exigem. Os requisitos de conta seguem o
modo: D1 local não precisa de conta externa; D1 implementado precisa de uma conta Cloudflare; Supabase
local precisa de uma conta Supabase ou de uma base de dados Postgres local compatível; Supabase implementado
precisa de Cloudflare e Supabase. Ainda não há migração automatizada de conteúdo entre D1 e Supabase,
então escolha a base de dados de produção antes de inserir conteúdo real. Veja
[**`docs/supabase-setup.md`**](docs/supabase-setup.md).

**O Stripe começa em modo de teste; o modo ao vivo exige ativação explícita.** O Stripe hospeda as páginas de pagamento,
os recibos, o Billing Portal, os reembolsos e as contestações; esta aplicação guarda apenas valores,
fundos, datas, estado e IDs do Stripe. Contribuições e as Inscrições pagas funcionam apenas com Supabase; o D1 não
oferece suporte a elas. Quando a configuração pedir um dos dois módulos, importe uma chave `sk_test_…` e
um segredo de assinatura `whsec_…` com as variáveis de ambiente de uso único `CHURCH_SETUP_STRIPE_SECRET_KEY` e
`CHURCH_SETUP_STRIPE_WEBHOOK_SECRET`; a configuração guarda os segredos de execução
e grava `STRIPE_MODE=test`. Para receber contribuições reais, siga a lista de verificação de entrada em produção do
guia do Supabase (chave live, webhook na versão de API `2025-03-31.basil`, `STRIPE_MODE=live`
mais `STRIPE_LIVE_CONFIRMED=1`). Um evento cujo modo não corresponde ao modo configurado é
rejeitado, e o Worker com Supabase executa uma recuperação durável a cada cinco minutos. Testes
locais não comprovam a entrega real do Stripe.

---

## Como funciona por dentro

Para os curiosos: o Church4Christ é construído com o **[Astro](https://astro.build/)**, que renderiza
as páginas no servidor, a correr como um único **Worker da Cloudflare**. Os dados da aplicação ficam no
backend escolhido — **D1** da Cloudflare ou **Supabase/Postgres** — e os ficheiros enviados ficam
no **R2** da Cloudflare (armazenamento de objetos); o e-mail sai pelo binding de e-mail da Cloudflare.
As páginas voltadas ao visitante **não carregam nenhum framework JavaScript no cliente** — são HTML
simples e rápido com um pouco de JavaScript puro (vanilla) —
o que explica em boa parte por que o site carrega rápido e custa tão pouco para operar. (A única
exceção fica atrás do início de sessão da equipa: o editor de páginas de arrastar e largar é um pequeno editor
em React que só a sua equipa descarrega; as páginas que ele publica continuam a ser HTML simples.)

Todo o visual vem dos **[design tokens](design/README.md)**: um conjunto de valores de cor e tipografia
que são compilados em três temas prontos (Sanctuary, Harvest, Midnight),
cada um com modo claro e escuro. O projeto tem **ampla cobertura automatizada** em
os seus fluxos de trabalho principais, para que os mantenedores possam verificar as alterações antes da implementação.

**Porquê estas escolhas?** As razões da implementação otimizada para a Cloudflare, da
stack Astro + Tailwind + TypeScript e dos casos em que uma plataforma gerida pode ser o
melhor modelo de operação estão descritas em
[**`docs/why-this-stack.md`**](docs/why-this-stack.md). Para o panorama técnico, veja
[`docs/architecture.md`](docs/architecture.md),
[`docs/design-system.md`](docs/design-system.md) e [`docs/i18n.md`](docs/i18n.md).

---

## Perguntas frequentes

**O que é o Church4Christ?**
Um sistema de gestão de igrejas (ChMS) e CMS para igrejas de código aberto. Ele combina um site
multilingue da igreja (13 idiomas de interface) com ferramentas para a equipa de pessoas e famílias, grupos,
escalas de voluntários, check-in infantil, presença, acompanhamento de visitantes e cuidado em oração.

**Existe uma alternativa gratuita e de código aberto ao Planning Center?**
O Church4Christ é uma opção. O código-fonte é gratuito sob a GPL-3.0 e a igreja aloja-o
por conta própria no Cloudflare Workers. Ele cobre pessoas, grupos, check-in, escalas de voluntários,
presença e um site da igreja, e pode ler o Planning Center People por meio de uma
sincronização opcional só de leitura durante a transição. Ele envia avisos por e-mail e, opcionalmente,
por SMS ou WhatsApp. Ele não tem as aplicações móveis nativas nem o planeamento de louvor do Planning Center. Veja
[Procura uma alternativa de código aberto ao Planning Center?](#procura-uma-alternativa-de-código-aberto-ao-planning-center)

**É gratuito?**
O software é gratuito. Alojamento, e-mail, base de dados e domínio podem gerar custos
consoante a sua configuração e o seu uso; algumas implementações pequenas cabem nas quotas gratuitas
dos fornecedores. Veja [Perfis de implementação e custos](#perfis-de-implementação-e-custos).

**Quais idiomas ele suporta?**
Treze idiomas de interface: inglês, chinês, espanhol, português de Portugal, português do Brasil, francês, alemão,
japonês, coreano, malaio, indonésio, vietnamita e hindi. Cada igreja escolhe quais o seu
site oferece e um idioma predefinido; as páginas em chinês também têm conversão com um clique de chinês simplificado
para tradicional. Mais idiomas podem ser adicionados; veja [docs/i18n.md](docs/i18n.md).

**Uma igreja pequena, sem desenvolvedor, consegue operá-lo?**
Funciona melhor quando um membro da equipa, um voluntário ou um parceiro com bons conhecimentos técnicos assume
a implementação e as atualizações. A configuração inicial no navegador e os guias para assistentes de IA reduzem esse esforço,
mas alguém ainda precisa de rever as alterações, fazer backup dos dados e implementar.

**Com o que ele é construído?**
Astro no Cloudflare Workers, com Cloudflare D1 ou Supabase/PostgreSQL para os dados e
Cloudflare R2 para os ficheiros multimédia. As páginas públicas não carregam nenhum framework no cliente.

---

## Contribuir e roteiro

Contribuições externas são bem-vindas: relatos de erros, pedidos de recursos e melhorias,
traduções, documentação e pull requests. Convidamos especialmente falantes nativos a rever
e validar as traduções existentes dos 13 idiomas da interface, para confirmar a precisão,
a naturalidade e a terminologia eclesiástica ou teológica. Comece pelo
[`CONTRIBUTING.md`](CONTRIBUTING.md) para o fluxo de fork e pull request, a configuração de desenvolvimento
e as cinco regras do projeto, e siga o [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

- Relate um bug ou proponha uma melhoria em
  [GitHub Issues](https://github.com/EquipWorks/church4christ/issues). Use o modelo de relato de bug
  ou de pedido de recurso. Ideias abertas e perguntas ficam em
  [GitHub Discussions](https://github.com/EquipWorks/church4christ/discussions).
- Falantes nativos podem validar, corrigir ou propor textos da interface com o
  modelo [Revisão e atualização de tradução](https://github.com/EquipWorks/church4christ/issues/new?template=translation_review.md).
  Não é preciso programar. Para editar os ficheiros de idioma, siga [`docs/i18n.md`](docs/i18n.md)
  e [`CONTRIBUTING.md`](CONTRIBUTING.md).
- O trabalho de engenharia conhecido e ainda não feito — confiabilidade, desempenho, valores
  fixos no código e tempo de build — está em
  [`docs/engineering-roadmap.md`](docs/engineering-roadmap.md).

**No horizonte (ainda não construído):** um "mercado de trocas" entre igrejas para partilhar
temas e conteúdo é uma ideia que estamos a considerar, não uma promessa. Se isso for importante para a sua
igreja, abra uma issue e vamos conversar.

---

## Segurança

Comunique um problema de segurança em particular, pelo [formulário privado do GitHub](https://github.com/EquipWorks/church4christ/security/advisories/new), e não numa issue pública. O [`SECURITY.md`](SECURITY.md) explica o modelo de segurança e o que verificar na implementação.

---

## Licença

O Church4Christ é software livre e de código aberto sob a **[Licença Pública Geral GNU
v3](LICENSE)** (GPL-3.0). Pode usá-lo e estudá-lo, modificá-lo em particular, partilhar cópias e
cobrar por cópias, desenvolvimento à medida, alojamento, suporte ou outros serviços comerciais.

Se distribuir uma versão modificada coberta pela licença, aplicam-se as condições da GPL: os destinatários devem
receber as liberdades da GPL aplicáveis, e o código-fonte correspondente deve ser disponibilizado sob
a GPL, como a licença exige. Modificações privadas não precisam ser publicadas. O simples facto de
executar uma versão modificada como serviço de rede, sem distribuir uma cópia, não aciona
por si só uma obrigação de partilhar o código-fonte no estilo da AGPL sob a GPLv3.

O ficheiro [`LICENSE`](LICENSE) é o que tem validade. Este resumo é oferecido para orientação e
não constitui aconselhamento jurídico.

---

## Sobre o EquipWorks

Church4Christ é um projeto do [EquipWorks](https://equipworks.org), um ministério cristão de tecnologia nativo em IA que equipa igrejas, ministérios cristãos e pessoas com tecnologia gratuita e de código aberto para servir ao Reino de Deus. O EquipWorks está em fase de formação como organização.

[Todos os projetos](https://equipworks.org/portfolio) · [Como trabalhamos](https://equipworks.org/how-we-work) · [Participar](https://equipworks.org/get-involved)

---

Feito com carinho, e com a ajuda da IA, para igrejas e organizações sem fins lucrativos de todo o mundo.
