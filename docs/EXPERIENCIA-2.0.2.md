# Dinevo 2.0.2 — Experiência comercial e de utilização

## Alterações

- Página comercial independente em `/`, com proposta de valor, planos, condições do teste e perguntas frequentes. O exemplo de fidelização é ilustrativo, não apresenta dados reais.
- Início de sessão em `/login.html`, visibilidade da palavra-passe, código de segurança revelado quando solicitado pelo servidor (ou pelo utilizador).
- Registo com preenchimento sugerido do endereço da carta e escolha do plano através da página comercial. O período gratuito continua a ser Essencial por 14 dias; a escolha de outro plano não desbloqueia funcionalidades.
- Visão geral com progresso calculado automaticamente a partir da descrição, contacto, logótipo, produtos disponíveis e mesas activas. O painel desaparece quando os quatro critérios estão cumpridos. A conclusão não comprova que o QR foi impresso ou que o logótipo remoto carregou.
- Indicadores de fidelização destacados nos planos elegíveis, valores de vendas por dia, incluindo datas sem vendas, e acessos rápidos às operações permitidas.
- Navegação móvel com painel lateral e controlo de fecho, grupos de operações reorganizados, indicadores de página activa e ícones SVG. Permissões e subscrições do servidor permanecem inalteradas.
- Melhor legibilidade, elementos de formulário e tabelas, cartas digitais em telemóvel e hierarquia visual dos cartões de cozinha e mesas. A carta mantém a identidade do restaurante.
- Ajustes de texto em português de Moçambique. Não constitui uma revisão linguística independente de todas as páginas.

## Actualização sem perder dados

1. Pare a instalação anterior (Ctrl+C). Na pasta antiga execute `npm run backup`. Guarde o caminho do backup mostrado no terminal.
2. Extraia o novo ZIP numa pasta separada. Abra a pasta `Dinevo` que contém `package.json`.
3. Copie o `.env` antigo para a nova pasta, mantendo a SECRET_KEY. Não partilhe este ficheiro. Confirme que DATA_DIR aponta para `./data` (ou configure uma pasta nova equivalente). Crie `data` na instalação nova e copie o backup para `data/dinevo.sqlite`. Não copie uma base de dados em utilização.
4. Execute `npm test` e depois `npm start`. Não execute `setup -- --demo` para migrar os dados existentes. Entre com as credenciais anteriores.
5. Abra http://localhost:3000 e pressione Ctrl+F5. Se a porta estiver ocupada, pare o servidor anterior.

Para uma instalação nova sem dados, execute `npm run setup -- --demo` antes dos testes. Nunca utilize as contas de demonstração em produção.

## Verificação executada

48 testes Node aprovados, 0 falhas; inclui os 45 anteriores e três novos sobre configuração inicial, modelo de gráfico e entrega das páginas comerciais. Verificação de sintaxe dos módulos JavaScript. Ensaio local com 200 pedidos, concorrência 20, zero falhas. O teste HTTP não substitui um teste de interface no navegador. A tentativa de navegar no Chromium local retornou `net::ERR_BLOCKED_BY_ADMINISTRATOR`, embora o endpoint de saúde respondesse normalmente.

## Aceitação visual no computador do cliente

- Zoom 100% (Ctrl+0); verificar a página comercial a 1366 px e num ecrã de telemóvel, a página de início de sessão e o registo. Confirmar a visibilidade da palavra-passe e MFA em conta de teste.
- Confirmar que a escolha do plano não altera a autorização do período gratuito. Verificar os quatro critérios de configuração com dados reais e confirmar que o painel desaparece no fim.
- Verificar a conta empresarial de demonstração: sala e mesas, pedidos, cozinha, pagamentos, fidelização, ofertas, configurações, menu e conta de cliente. Confirmar nome da mesa, envio e recepção, oferta após pagamento, resgate e retorno.
- Confirmar a navegação móvel, abertura/fecho do painel lateral, foco no teclado e que os controlos não se sobrepõem.
- Não realizar pagamentos reais antes de validar as credenciais e o fornecedor.

## Limitações preservadas

Esta revisão é sobretudo visual e de usabilidade; não substitui certificação fiscal, migração efectiva para PostgreSQL, sincronização offline integral, processamento salarial, débitos recorrentes ou devoluções automáticas no fornecedor. As integrações externas ainda precisam de credenciais e validação real. Auditoria de segurança independente, ensaio de carga em produção e aceitação completa no navegador permanecem pendentes. Não é possível garantir uma classificação de 10/10 sem observação de utilização real.
