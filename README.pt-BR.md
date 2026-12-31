[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [Deutsch](README.de.md) | [繁體中文](README.zh-TW.md) | [한국어](README.ko.md) | [Français](README.fr.md) | [Español (Latinoamérica)](README.es.md) | **Português (Brasil)** | [Русский](README.ru.md) | [Українська](README.uk.md)

# Folder Zones

Classifique pastas inteiras, notas individuais e outros arquivos, como PDFs e imagens, em cinco zonas, arrastando-os, sem tirar seus arquivos do lugar.

Arraste pastas para as zonas. Seus arquivos ficam onde estão.

![Arraste pastas para as zonas. Seus arquivos ficam onde estão.](assets/sort.gif)

Abra uma pasta, coloque os itens na ordem que quiser e faça referência a um recurso em um projeto.

![Abra uma pasta, coloque os itens na ordem que quiser e faça referência a um recurso em um projeto.](assets/open.gif)

Arquive o que já terminou. As notas arquivadas são somente leitura, e você pode tirá-las de lá a qualquer momento.

![Arquive o que já terminou. As notas arquivadas são somente leitura, e você pode tirá-las de lá a qualquer momento.](assets/archive.gif)

> Situação: 0.1.1, ainda não testado em celulares nem com serviços de sincronização reais. Faça antes um backup do seu cofre. Consulte [CHANGELOG.md](CHANGELOG.md).

## As zonas

| Zona | O que vai nela |
|---|---|
| **Projects** | Trabalhos com objetivo e prazo. Ambos são obrigatórios. |
| **Areas** | Aquilo de que você cuida sem data de término. |
| **Resources** | Referências úteis e temas de interesse, inclusive os que você usa com frequência. |
| **Archives** | Trabalhos concluídos ou inativos. |
| **Unsorted** | Tudo o que você ainda não classificou. |

As cores seguem essa prioridade: Projects é a que mais se destaca, e Archives, a que menos se destaca. Unsorted só fica colorida enquanto houver algo esperando nela. Você pode escolher a cor de cada zona nas configurações.

## O que ele faz

- **Tela inicial, ícones e árvore.** A tela inicial mostra as cinco zonas, com as subpastas como ramos abaixo da pasta a que pertencem. Abra uma zona ou pasta e o conteúdo aparece na barra lateral direita como ícones ou lista, acima dos detalhes do que você selecionar (mantenha Cmd/Ctrl pressionado para abri-lo na área principal), ou navegue por tudo em uma árvore na barra lateral. A tela inicial também pode ser a tela de abertura do Obsidian, e a árvore pode ocupar o lugar do explorador de arquivos ao iniciar.
- **Arrastar e soltar.** Arraste itens entre zonas, pastas e painéis ou use o menu, o teclado ou os comandos. Também é possível arrastar um grupo inteiro de uma etiqueta ou de um mês, ou arquivos e pastas do próprio explorador de arquivos do Obsidian. Arraste itens na tela inicial, na barra lateral direita ou na árvore para colocá-los na ordem que quiser, ou arraste o título de uma zona sobre outro para trocar as duas de lugar.
- **Selecionar, copiar e colar.** Arraste a partir de um espaço vazio para desenhar um retângulo e selecionar vários itens. Copiar, recortar e colar funcionam pelo menu do botão direito e com Cmd/Ctrl+C, X e V.
- **Etiquetas.** Clique com o botão direito em uma nota para adicionar uma etiqueta, ou em uma pasta para etiquetar todas as notas dela.
- **Lembretes.** O Folder Zones avisa quando o prazo de um projeto está próximo, no próprio dia e logo depois que ele vence. Você também pode criar seu próprio lembrete, com data, hora e observação, pelo menu do botão direito. Em qualquer zona, exceto Archives, uma subpasta pode ter prazo e lembretes próprios, independentes da pasta principal.
- **Os arquivos ficam onde estão.** Mover algo entre zonas muda o registro, não o local. Os arquivos só são movidos quando você os solta em uma pasta ou os tira de uma, e então o Obsidian atualiza os links conforme as suas configurações.
- **Referências.** Copie um recurso para um projeto (mantenha Option pressionado no Mac, ou Ctrl nos demais sistemas, ao arrastar) para fazer referência a ele sem duplicá-lo. Se você editar um recurso usado em vários lugares, poderá escolher entre criar uma cópia separada e alterar o recurso compartilhado. As alterações feitas em uma cópia podem ser propostas ao original.
- **Itens arquivados que não mudam.** Arquivar salva as notas, seus anexos e a versão de cada nota a que elas fazem referência. Notas arquivadas não podem ser editadas no Obsidian; se outro programa alterar uma delas, você é avisado e pode restaurá-la. Você pode tirar algo de Archives a qualquer momento, e a versão arquivada é mantida.
- **Revisão.** Lista projetos parados, projetos sem objetivo e itens que não são mais usados. Nada muda sozinho.
- **Pesquisa** em nomes e textos, inclusive em japonês, com filtros como `in:archive`.
- **Lixeira.** O que você joga fora continua no lugar até ser excluído permanentemente.
- **Desfazer** para quase todas as operações. A exclusão permanente não pode ser desfeita.
- **Vários dispositivos.** Cada dispositivo grava apenas o próprio registro, então não há um arquivo compartilhado que possa gerar conflitos no seu serviço de sincronização.
- **Saia quando quiser.** Exporte tudo para pastas comuns, separadas por zona, ou remova todas as chaves do plugin das suas notas.

A interface segue o idioma do Obsidian: inglês, japonês, chinês (simplificado e tradicional), alemão, coreano, francês, espanhol (América Latina), português (Brasil), russo e ucraniano. Nos demais idiomas, a interface aparece em inglês, e os nomes das zonas são os mesmos em todos. As traduções que não sejam a inglesa e a japonesa ainda não foram verificadas por falantes nativos; correções são bem-vindas.

## Onde os dados são guardados

- **Nas suas notas:** propriedades cujos nomes começam com `folderzones_`. Apenas outras duas podem ser alteradas: `aliases`, quando o título é diferente do nome do arquivo, e `tags`, quando você adiciona ou remove etiquetas.
- **Outros arquivos (PDFs, imagens, canvas etc.):** nada é gravado neles. A zona e o local ficam no registro de operações.
- **No seu cofre:** uma pasta `_folder-zones` com o registro de operações e as versões salvas. **Não a exclua**: as versões arquivadas ficam nela. No Obsidian Sync, ative *Sincronizar todos os outros tipos*. Você pode adicionar `_folder-zones/` a *Arquivos excluídos* para deixá-la fora da pesquisa.
- **Neste dispositivo, fora do cofre:** o identificador do dispositivo no armazenamento local, e o índice de pesquisa e o histórico de uso no IndexedDB.
- **Área de transferência:** o plugin só grava nela quando você copia itens ou links.
- **Rede:** nenhum uso. O plugin não envia nada a lugar nenhum e não há telemetria.

Instalar o plugin não grava nada no seu cofre até que você classifique algo ou execute a configuração inicial.

## Limitações

- Os lembretes só aparecem enquanto o Obsidian está em execução; os perdidos aparecem na próxima vez que você o abrir. Em celulares, aparecem apenas dentro do Obsidian.
- As notas arquivadas são protegidas apenas dentro do Obsidian. Outros aplicativos ainda podem alterar os arquivos; o plugin detecta isso e oferece a opção de restaurá-los.
- A exclusão permanente não alcança backups, o histórico do seu serviço de sincronização nem dispositivos que ainda não sincronizaram.
- Uma nota cujas propriedades (YAML) não podem ser lidas não pode ser classificada nem arquivada até que você as corrija, para que nada nelas se perca.
- Arquivos que não são notas não podem ter etiquetas, e arquivos com mais de 200 MB não podem ser arquivados individualmente. Se você renomear um arquivo desses fora do Obsidian e outro tiver o mesmo tamanho e a mesma data e hora, o plugin não consegue distingui-los e pede que você verifique.

## Instalação

Baixe os arquivos da [versão mais recente](https://github.com/matthew-pot/obsidian-folder-zones/releases/latest). Copie `main.js`, `manifest.json` e `styles.css` para `.obsidian/plugins/folder-zones/` e ative o plugin. A árvore aparece como uma aba na barra lateral esquerda, ao lado do explorador de arquivos. Se você a fechar, o comando **Abrir árvore** a traz de volta.

## Desenvolvimento

```
npm ci
npm test
npm run build
npm run perf
```

## Licença

[MIT](LICENSE). Bibliotecas incluídas: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

PARA é uma marca da Forte Labs, LLC, registrada nos Estados Unidos. Este plugin é um projeto independente, sem afiliação com a Forte Labs nem endosso dela.
