> Guia anterior. Consulte `REVISAO-2.0.1.md` para o estado e instruções actualizados.

> Histórico da primeira entrega 2.0. Para a revisão ampliada, consulte ACTUALIZACAO-2.0.md e TEST-RESULTS.txt.

# Dinevo 2.0 — Guia de validação e lançamento

## Planos (preços em MT, antes de tratamento fiscal contratual)
| Plano | Instalação | Mensalidade | Funcionalidades |
|---|---:|---:|---|
| Essencial | 7 500 | 2 500 | Carta, QR, indicadores básicos |
| Profissional | 15 000 | 5 000 | Pedidos, mesas, cozinha, pagamentos manuais, fidelização, reservas, inventário, receitas, finanças |
| Premium | 25 000 | 9 500 | Profissional + assistente do menu, campanhas e regras automáticas |
| Empresarial | 50 000 | 20 000 | Premium + filiais e relatórios históricos por filial |
Registo próprio oferece 14 dias do Essencial. A agência confirma subscrições manualmente. O plano pretendido não desbloqueia recursos pagos. Permissões de API e de interface são independentes.

## Aceitação manual antes de utilização real
1. Registar um restaurante com email de teste e plano pretendido Premium; verificar que só possui Essencial. Confirmar que o painel de agência consegue activar Premium com dias pagos; testar suspensão e expiração.
2. Configurar nome, cor, descrição, logótipo e contactos; criar produtos com fotografias e mesas com nomes inequívocos. Em produção, PUBLIC_URL deve ser o endereço HTTPS acessível aos clientes antes de imprimir os códigos QR.
3. Em dois dispositivos, abrir a carta com QR de duas mesas diferentes, criar pedidos e confirmar identificação em Sala e mesas, Pedidos e Cozinha. Testar pedidos adicionais, transferências, chamadas, preparação, entrega e encerramento. QR identifica a mesa, não prova presença física; equipa deve aceitar pedidos e validar clientes. Evitar aceitar QR reutilizado fora do estabelecimento sem confirmação.
4. Criar conta de cliente, pagar pedido com a conta aberta, verificar pontos e histórico; regressar noutro dia, verificar indicador; gerar e validar código de recompensa uma única vez; submeter opinião privada. Não associar automaticamente contas antigas só por telefone.
5. Testar pagamentos com numerário e dois métodos num pedido; valores devem somar total exacto. Confirmar recebimento real antes de marcar pago. O sistema não cobra carteiras nem cartões.
6. Definir receita utilizando unidades inteiras coerentes (gramas, mililitros, unidades) e custo por unidade; fazer pedido, cancelar antes de pagamento e verificar reposição de stock. O consumo é registado no momento de pedido, não prova consumo físico. Confirmar desperdícios manualmente em movimentos. Registar despesas e reconciliar relatórios. Saldo estimado não é lucro contabilístico.
7. Testar conta de cozinha, atendimento, caixa, marketing, gestor e proprietário; verificar URLs directos e dados de outro restaurante. Turnos registam início e fim, não constituem folha salarial.
8. Testar computador, tablet e telemóvel, incluindo teclado, Internet interrompida, envio duplo, hora local, impressão e recuperação de erros. Uma perda de rede não autoriza uma ordem offline.
9. Testar restauração do backup numa instalação separada. Testar carga realista, segurança independente, exposição de segredos e monitorização.

## Marketing e retenção
- Recompensas e pontos são definidos pelo proprietário. O cliente autenticado gera um código de troca válido por 10 minutos; a equipa valida e deduz pontos. Clientes sem conta continuam a poder ser reconhecidos manualmente, sem acesso a conta autenticada de terceiros.
- Consentimento de marketing é opcional e distinto da conta; a equipa confirma contacto e consentimento antes de activar. A retirada é possível através da conta, do pedido ou da equipa. Não condicione avaliações públicas a benefícios.
- Campanhas Premium/Empresarial usam modelos aprovados pela Meta; os campos de idioma e nome devem corresponder exactamente ao modelo. Configure META_API_VERSION, SECRET_KEY e credenciais por restaurante. Regresso automático: aniversário e 30 dias sem visita, janela 09:00–17:00 em Moçambique, tentativas registadas uma vez por ano de aniversário ou episódio de inactividade. Máximo 10 tentativas por restaurante por execução de regras. Resultados ambíguos não são repetidos automaticamente. Uma aceitação da API não comprova entrega. O agendador depende de uma única instância do servidor em funcionamento. Campanhas manuais têm limite 100 destinatários. Verifique as regras e consentimentos com contactos de teste primeiro.
- Assistente do menu: OPENAI_API_KEY e modelo suportado. Sem chave funciona em modo de pesquisa de catálogo. Nunca certifica alergénios. Não inclui assistente gerencial generativo ou previsão estatística validada.

## Infraestrutura e o que ainda não está concluído
A versão mantém Node.js 22 e SQLite/WAL para preservar compatibilidade e reduzir custos de arranque; não implementa PostgreSQL nem arquitectura distribuída. Utiliza registos JSON e algumas listas completas; escalar requer paginação, normalização, testes de concorrência e carga. O navegador não foi testado neste ambiente: navegação local Chromium devolveu ERR_BLOCKED_BY_ADMINISTRATOR. Testes HTTP e de lógica não substituem testes visuais/end-to-end. Windows foi simulado para a correcção de caminhos, não executado aqui.

Não há integração automática M-Pesa/e-Mola/cartão, cobrança automática de subscrições, emissão de factura fiscal, reembolso electrónico, divisão do total por pessoa com liquidações em momentos separados, descontos/modificadores complexos, cartões-presente, referidos, níveis VIP, compras a fornecedores, folhas salariais, detecção inteligente de fraude, sincronização offline, MFA, verificação de email/telefone ou recuperação autónoma de palavra-passe do cliente, gestão completa de eliminação/exportação de dados pessoais, permissões de colaborador por filial, gestão integral de devoluções, notificações push ou filas distribuídas. Não simule esses recursos como concluídos. Algumas funções anteriores permanecem simples (reservas, auditoria, campanhas, stock, políticas e website de entrada). Não há garantia de vendas, retorno dos clientes ou ausência de erros.

## Publicação
1. Obtenha domínio e servidor Linux dedicado, registe empresa e valide termos, política de privacidade, fiscalidade, obrigações de facturação e contratos com profissionais locais. Os textos fornecidos são modelos, não aconselhamento jurídico.
2. Configure `.env` a partir de `.env.example`: NODE_ENV=production, HOST=0.0.0.0 no Docker, PUBLIC_URL=https://o-seu-dominio, DATA_DIR=/app/data no Docker, SECRET_KEY longa aleatória, ADMIN_PASSWORD forte para primeira instalação. Não use a base demo. Nunca coloque `.env` em Git.
3. Docker: `docker compose build`, `docker compose run --rm dinevo node scripts/setup.js`, `docker compose up -d`. Configure Caddy/reverse proxy HTTPS para a porta local 3000 e DNS. Exponha apenas HTTPS; proteja SSH. Consulte documentação anterior para pormenores.
4. Crie cópias de segurança fora do servidor com controlo de acesso; proteja a SECRET_KEY separadamente. Configure alertas, monitorização, testes de restauração e procedimentos de suporte.
5. Integrações reais exigem credenciais aprovadas e testes de ponta a ponta. Antes de clientes pagantes, valide toda a checklist e corrija falhas detectadas.
