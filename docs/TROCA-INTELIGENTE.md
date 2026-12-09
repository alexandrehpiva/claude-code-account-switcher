# ADR: troca inteligente de conta (09/12/2026)

## Status

Aceita (09/12/2026). Substitui a regra "acima do limiar, entra na mais leve" de `eaed614` para a troca automática sem o dono (`decideUnattended`) e alinha o `cca auto` manual (`decideAuto`) ao mesmo plano de saída e à mesma ordem de destino.

## Contexto

Pedido do dono, nas palavras dele:

> "Na verdade eu gosto de usar até o fim do limite de uma conta quando o reset está próximo demais para não ficar gastando tokens de outra conta sendo que podemos usar da que já vai ter resetado... a ideia é otimizar para obter a maior quantidade de tokens possível. Caso o reset ainda esteja longe, vale a ideia de 90% mudar de conta para manter tokens em mais do que uma conta disponíveis."

> "Quando uma conta fica acima de 90%, pode ser trocada por uma outra que está mais leve, mas quando não tiver nenhuma conta do Claude abaixo de 90% para trocar novamente, vamos usando as contas que tem até estourar o limite de todas."

> "vamos supor que está no sábado já e a conta que reseta no sábado às 21h ainda tem uns 5% ou 6% sobrando de uso. Mesmo que naquele momento esteja em uma conta com 100% livre, vale fazer um switch para usar o que temos da conta que vai resetar logo e depois fazer switch de novo para uma outra conta mais livre."

Cada conta tem duas janelas de uso medidas (`UsageSample`): 5 h e semana, cada uma com percentual e horário de reset. Capacidade que não é usada até o reset se perde. A regra anterior olhava só o percentual: saía aos 90% mesmo com o reset a minutos, e escolhia o destino pela conta mais vazia, sem olhar quando a folga de cada uma expira.

Casos reais de 09/12 que motivaram:

- 06:31 (BRT): a `pessoal` (ativa) passou de 91% (09:04Z) a 97% (09:30Z) e 100% (429 às 09:31:59Z); a janela de 5 h dela só resetava às 12:10Z (longe). A `maitha-a` respondia (5 h em 0 a 2%, semana 92 a 93%).
- 09:03:50 (BRT): a `maitha-a` chegou a 95% na semana (reset 13/12, longe); a troca para a `maitha-b` (0%) foi recusada pela trava de escrita recente no slot (escrita havia 2 s, janela de 10 s) e só aconteceu na rodada seguinte (09:08:59 BRT).

## Decisão

### Termos

- **Percentual efetivo** de uma janela: o medido, ou 0 se o reset dela já passou (`effectivePercent`).
- **Pior janela** (`worstUsage`): a de maior percentual efetivo; bloqueada vale 100.
- **Folga** de uma conta: 100 menos a pior janela. **Expira** no reset da pior janela.
- **Janela que prende a ativa** (`ExitPlan.limitingWindow`): entre as janelas em ou acima do limiar, a que reseta por último (é ela que precisa resetar para a conta voltar abaixo do limiar); se nenhuma está no limiar, a pior janela.

### 1. Quando sair da ativa (plano de saída)

1. Ativa bloqueada: sai (motivo `exit-blocked`), sem esperar o intervalo mínimo.
2. **Reset perto**: a janela que prende a ativa reseta em até `nearResetFiveHourMinutes` (5 h, padrão 45 min) ou `nearResetWeekHours` (semana, padrão 12 h). A ativa segue até `nearResetCeilingPercent` (padrão 98%). Acima do limiar e abaixo do teto: mantém, motivo `stay-near-reset`. Trocar nessa hora só gastaria folga de outra conta que não ia expirar.
3. **Reset longe**: sai no limiar (`thresholdPercent`, 90%), para manter capacidade em mais de uma conta (`exit-threshold`).
4. **Projeção**: o ritmo de consumo de cada janela da ativa é a maior taxa (pontos percentuais por minuto) entre medições consecutivas do mesmo período da janela (mesmo horário de reset) nos últimos `projectionLookbackMinutes` (padrão 30). Projeta-se o percentual em `projectionHorizonMinutes` (padrão 10: a idade da medição mais a próxima rodada de 5 min), sem passar do reset da janela. Se alguma janela chega a 100%, sai antes (`exit-projected`), mesmo abaixo do limiar ou do teto. A taxa é a maior entre pares (pessimista) de propósito: o consumo vem em rajadas (97% a 100% em 90 s no caso das 06:31). Sem histórico, não há projeção.
5. A janela que reseta não basta se a outra continua cheia: com a 5 h a 95% resetando em 20 min e a semana a 92% resetando em dias, a janela que prende é a semana (reseta por último), então o reset está longe e a ativa sai no limiar.

### 2. Para onde ir (ordem de destino)

Candidatas: as mesmas de antes (no cofre, outra conta real, política das pastas abertas, sem reserva de outro titular, medida, não bloqueada, sem cópia velha no cofre). Sai também quem tem folga abaixo de `minCandidateSlackPercent` (padrão 5%).

Ordem, em níveis:

1. **Colheita** (`harvest`): a semana reseta em até `harvestWeekHours` (padrão 12 h) e sobram pelo menos `harvestMinSlackPercent` (padrão 5%) na semana e na pior janela.
2. **Abaixo do limiar**.
3. **Acima do limiar**: só entra se estiver mais leve que a ativa (regra do dono: sem ninguém abaixo de 90%, usa as contas até estourar todas).

Dentro de cada nível: **a folga que expira antes primeiro** (earliest deadline first), depois a de mais folga, depois a classe preferida (`preferClass`), depois o id. Só espera (`wait`, o roteador passa para o Grok) quando a ativa está bloqueada e nenhuma candidata serve.

### 3. Colheita da sobra que expira

Com a ativa sem precisar sair, se existe candidata no nível colheita e a própria ativa não está colhendo (a semana dela não reseta dentro de `harvestWeekHours`), troca para a candidata (`harvest-expiring`), respeitando o intervalo mínimo e a reserva da ativa. A colheita fica registrada no `auto-state.json` (conta colhida, conta de origem, reset da semana colhida).

Fim da colheita, sozinho:

- A sobra acaba: a conta colhida tem o reset perto, então segue até o teto (98%) ou a projeção de estouro e sai pela ordem de destino normal.
- A semana colhida reseta: volta para a conta de origem (`harvest-return`), se ela ainda é candidata abaixo do limiar; senão segue a regra normal (a colheita continua registrada e a volta pode vir numa rodada seguinte).

Não há ping-pong: depois da colheita a conta colhida fica sem sobra (abaixo do mínimo) ou com a semana nova (fora do horizonte), e nenhuma das duas condições a traz de volta como colheita. Cada ida e volta são duas trocas, e o intervalo mínimo vale para as duas.

### 4. Volta para a classe preferida

Continua (`return-preferred`, ativa fora da classe preferida e a preferida com folga de limiar menos margem), mas só quando a folga da preferida expira antes ou junto da folga da ativa. Sem isso, a volta desfaria a ordem por expiração (e uma colheita) meia hora depois.

### 5. Explicação

Toda decisão devolve uma frase em português com o motivo e os números (vai para o `auto.log` e para o `message` do evento), o plano de saída (`plan`) e o ranking de destinos (`ranking`) com folga e expiração de cada candidata. `cca auto simulate` mostra isso sobre o estado atual sem trocar nada.

### 6. O que não muda

Intervalo mínimo entre trocas (exceto ativa bloqueada), reservas, política de pastas, cópia velha do cofre, conta não medida nunca é candidata, aviso único de "sem candidata", trava de escrita recente no slot, fallback para o Grok no roteador (separado). O roteador (`src/router/claude-capacity.ts`) reaplica a decisão só para leitura e não passa histórico nem colheita; o contrato `noSlack` (espera por falta de candidata) e `activeBlocked` fica igual.

## Parâmetros (`auto.json`, com padrão no schema)

| Campo                       | Padrão | Para quê                               |
| --------------------------- | ------ | -------------------------------------- |
| `thresholdPercent`          | 90     | Sai aqui com reset longe               |
| `nearResetFiveHourMinutes`  | 45     | Reset de 5 h "perto"                   |
| `nearResetWeekHours`        | 12     | Reset da semana "perto"                |
| `nearResetCeilingPercent`   | 98     | Até onde segue com reset perto         |
| `minCandidateSlackPercent`  | 5      | Folga mínima de destino                |
| `projectionHorizonMinutes`  | 10     | Horizonte da projeção                  |
| `projectionLookbackMinutes` | 30     | Histórico usado no ritmo               |
| `harvestWeekHours`          | 12     | Semana de outra conta resetando "logo" |
| `harvestMinSlackPercent`    | 5      | Sobra mínima que vale a colheita       |

## Alternativas consideradas

- **Valor em risco = folga ÷ tempo até o reset** (proposta inicial). Inverte o exemplo do próprio pedido: às 09:10 a `pessoal` (62% que expiram em ~5,5 dias, 0,46 %/h) ficaria atrás da `maitha-b` (100% em ~7 dias, 0,6 %/h), embora a folga da `pessoal` expire antes. Para capacidade que perece, a ordem pelo prazo (EDF) é a que não desperdiça quando dá para usar tudo; a razão mede pressão, não ordem. Escolhido: EDF.
- **Colher também janela de 5 h.** Toda conta tem janela de 5 h resetando a cada 5 h; colher a sobra delas viraria troca constante. O orçamento que se perde de verdade é o da semana. Escolhido: colheita só da semana.
- **Rebalancear sempre pela expiração** (trocar mesmo abaixo do limiar sempre que outra expira antes). Troca demais por ganho pequeno; a colheita cobre o caso que importa (sobra que expira em horas).
- **Projeção pela taxa média.** Suaviza a rajada que estourou a conta às 06:31; a maior taxa entre pares é pessimista de propósito.

## Consequências

- Mais trocas em fim de semana de reset (colheita e volta) e menos trocas inúteis perto do reset.
- Percentuais de planos diferentes (Pro x Team) não são a mesma quantidade de tokens; a ordem compara percentual e prazo, não tokens absolutos (não há dado de tamanho do plano).
- Sem histórico persistido a projeção não age; o job passa a guardar um histórico curto por conta em `usage-history.json` (0600, podado).
- Arquivos `auto.json` e `auto-state.json` gravados pela versão nova têm campos que a versão anterior (schema estrito) recusa; voltar de versão exige regravar o `auto.json` com `cca auto enable` da versão antiga (ver o plano de ativação).
