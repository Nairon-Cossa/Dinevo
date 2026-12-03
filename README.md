# Dinevo 2.0.2 — Powered by Angels Path Agency

Aplicação de gestão e fidelização para restaurantes, em português. Esta entrega consolida a versão original, a correcção Windows e os novos módulos. É uma revisão ampliada para validação pré-produção, não uma certificação de operação comercial.

## Revisão actual
Consulte `docs/REVISAO-2.0.1.md` para os novos módulos, instalação, testes e limites actualizados. Os guias anteriores são históricos quando contradizem esta revisão.

## Windows: começar do zero (sem custos externos)
1. Pare a versão anterior com Ctrl+C. Não apague a pasta anterior.
2. Extraia o ZIP para uma nova pasta, por exemplo `Documentos\Dinevo_2.0\Dinevo`. Abra a pasta que contém `package.json` no VS Code.
3. Terminal > Novo Terminal. Execute `node -v` (22.13 ou superior, Node 22 recomendado).
4. Execute `npm run setup -- --demo`. Guarde a palavra-passe aleatória da agência mostrada no terminal.
5. Execute `npm test`. São esperados 45 testes aprovados. Para o ensaio local de carga, execute `npm run test:load`. Depois execute `npm start`.
6. Abra http://localhost:3000 para a página comercial ou http://localhost:3000/login.html para iniciar sessão. Conta de demonstração: `owner@demo.local`, palavra-passe `DinevoDemo!2026`. Agência: `admin@dinevo.local` e a palavra-passe criada. Não utilize as credenciais de demonstração em produção.
7. Carta digital: http://localhost:3000/r/demo. Registo de restaurante: http://localhost:3000/register.html.

Não é necessário instalar dependências npm: utiliza módulos nativos Node.js e o gerador QR incluído. SQLite pode apresentar um aviso experimental. O aviso não significa falha.

## Importar dados da versão anterior
**Não faça isto se apenas quer experimentar a demonstração nova.**
- Pare ambos os servidores. Na pasta anterior execute `npm run backup`; o comando imprime a localização do ficheiro SQLite de backup. Guarde também uma cópia segura da pasta anterior e do `.env` (contém segredos, nunca envie por email ou Git).
- Na nova pasta, antes de iniciar/configurar, crie `data` e copie o ficheiro SQLite de backup para `data/dinevo.sqlite`. Copie o `.env` anterior para a nova pasta. Confirme que `DATA_DIR=./data`, ou ajuste o destino se utilizava uma pasta personalizada. Não substitua uma base de dados nova com dados que queira conservar.
- Execute `npm run setup` (sem `--demo`), `npm test`, `npm start`. As tabelas novas são criadas automaticamente, os dados antigos permanecem. Utilize as suas credenciais antigas. Teste primeiro numa cópia; em caso de problemas, volte à pasta anterior, sem usar a base alterada na versão antiga.
- O backup não inclui `.env`; preserve a mesma SECRET_KEY para ler credenciais externas já cifradas. Altere palavras-passe antigas que foram partilhadas.

## Fluxo recomendado
- Restaurante: criar conta (14 dias do plano Essencial; plano pretendido não é activado automaticamente), identidade, produtos, mesas QR, equipa. Agência confirma pagamento e activa o plano contratado.
- Cliente: digitaliza QR, vê marca do restaurante, pode criar conta no clube de vantagens (Profissional ou superior), encomenda, acompanha estado, recebe pontos após pagamento, regressa, usa recompensa através de código único, envia avaliação privada.
- Equipa: Sala e mesas identifica a mesa e os pedidos; Pedidos e caixa regista pedidos visuais; Cozinha prepara; Pagamentos confirma valores reais (inclui vários métodos por pedido); encerre a mesa quando todos os pedidos tiverem sido servidos e pagos.
- Proprietário: Fidelização, relatórios, receitas de ingredientes, despesas, turnos, campanhas e regras automáticas de regresso. Os indicadores de visitas representam clientes identificados e dias distintos, não todos os visitantes.

## Novos módulos nesta revisão
- Ofertas e membros: descontos após primeira/segunda visita, convites, níveis de fidelização, ofertas individuais e respostas privadas.
- Opções dos pratos: preços e selecções validados no servidor; disponíveis na carta e no caixa.
- Compras e fornecedores, horário da equipa, vales-presente, reembolsos registados, notificações e recomendações.
- Segurança da conta: autenticador TOTP, recuperação e confirmação de email com serviço configurado.
- Pagamento electrónico e renovação através de RatixPay; requer credenciais e validação real.
- Consulte `docs/ACTUALIZACAO-2.0.md` para configuração, limitações e aceitação.

## Documentação
- `docs/RELEASE-2.0.md`: funções, limites, testes de aceitação e implantação.
- `docs/SETUP-AND-OPERATIONS.md`: configuração técnica da versão original, ainda aplicável a Docker, WhatsApp e OpenAI; o guia desta versão prevalece.
- `docs/TEST-RESULTS.txt`: saída real dos testes de integração.

Não publique sem validar navegadores/dispositivos, segurança, privacidade, fiscalidade, pagamentos e recuperação de dados. Veja o guia da versão.

## Revisão de experiência 2.0.2

Consulte `docs/EXPERIENCIA-2.0.2.md` para as alterações, resultados e testes de aceitação visual. A versão não altera o esquema da base de dados.
