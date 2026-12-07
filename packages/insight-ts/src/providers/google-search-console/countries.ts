/**
 * ISO 3166-1 alpha-2 and alpha-3 pairs, plus Kosovo (`XK`/`XKK`), five characters each. Search
 * Console reports and filters countries as lowercase alpha-3 codes; Insight.ts uses uppercase
 * alpha-2 codes, as Cloudflare does.
 */
const pairs =
    'ADANDAEAREAFAFGAGATGAIAIAALALBAMARMAOAGOAQATAARARGASASMATAUTAUAUSAWABWAXALAAZAZEBABIHBBBRB' +
    'BDBGDBEBELBFBFABGBGRBHBHRBIBDIBJBENBLBLMBMBMUBNBRNBOBOLBQBESBRBRABSBHSBTBTNBVBVTBWBWABYBLR' +
    'BZBLZCACANCCCCKCDCODCFCAFCGCOGCHCHECICIVCKCOKCLCHLCMCMRCNCHNCOCOLCRCRICUCUBCVCPVCWCUWCXCXR' +
    'CYCYPCZCZEDEDEUDJDJIDKDNKDMDMADODOMDZDZAECECUEEESTEGEGYEHESHERERIESESPETETHFIFINFJFJIFKFLK' +
    'FMFSMFOFROFRFRAGAGABGBGBRGDGRDGEGEOGFGUFGGGGYGHGHAGIGIBGLGRLGMGMBGNGINGPGLPGQGNQGRGRCGSSGS' +
    'GTGTMGUGUMGWGNBGYGUYHKHKGHMHMDHNHNDHRHRVHTHTIHUHUNIDIDNIEIRLILISRIMIMNININDIOIOTIQIRQIRIRN' +
    'ISISLITITAJEJEYJMJAMJOJORJPJPNKEKENKGKGZKHKHMKIKIRKMCOMKNKNAKPPRKKRKORKWKWTKYCYMKZKAZLALAO' +
    'LBLBNLCLCALILIELKLKALRLBRLSLSOLTLTULULUXLVLVALYLBYMAMARMCMCOMDMDAMEMNEMFMAFMGMDGMHMHLMKMKD' +
    'MLMLIMMMMRMNMNGMOMACMPMNPMQMTQMRMRTMSMSRMTMLTMUMUSMVMDVMWMWIMXMEXMYMYSMZMOZNANAMNCNCLNENER' +
    'NFNFKNGNGANINICNLNLDNONORNPNPLNRNRUNUNIUNZNZLOMOMNPAPANPEPERPFPYFPGPNGPHPHLPKPAKPLPOLPMSPM' +
    'PNPCNPRPRIPSPSEPTPRTPWPLWPYPRYQAQATREREUROROURSSRBRURUSRWRWASASAUSBSLBSCSYCSDSDNSESWESGSGP' +
    'SHSHNSISVNSJSJMSKSVKSLSLESMSMRSNSENSOSOMSRSURSSSSDSTSTPSVSLVSXSXMSYSYRSZSWZTCTCATDTCDTFATF' +
    'TGTGOTHTHATJTJKTKTKLTLTLSTMTKMTNTUNTOTONTRTURTTTTOTVTUVTWTWNTZTZAUAUKRUGUGAUMUMIUSUSAUYURY' +
    'UZUZBVAVATVCVCTVEVENVGVGBVIVIRVNVNMVUVUTWFWLFWSWSMXKXKKYEYEMYTMYTZAZAFZMZMBZWZWE'

/** The code Search Console reports for searches without a country. */
export const unknownCountry = 'zzz'

let tables: { alpha2: Map<string, string>; alpha3: Map<string, string> } | undefined

const table = () => {
    if (!tables) {
        const alpha2 = new Map<string, string>()
        const alpha3 = new Map<string, string>()
        for (let index = 0; index < pairs.length; index += 5) {
            const two = pairs.slice(index, index + 2)
            const three = pairs.slice(index + 2, index + 5).toLowerCase()
            alpha2.set(three, two)
            alpha3.set(two, three)
        }
        tables = { alpha2, alpha3 }
    }
    return tables
}

/**
 * The alpha-2 code for a Search Console country: `null` for `zzz`, which has none, and the
 * uppercase alpha-3 code for one this table does not know, so it never reads as `null`.
 */
export const alpha2Country = (alpha3: string): string | null => {
    const code = alpha3.toLowerCase()
    if (code === unknownCountry) return null
    return table().alpha2.get(code) ?? alpha3.toUpperCase()
}

/** The Search Console country for an alpha-2 code. */
export const alpha3Country = (alpha2: string): string | undefined =>
    table().alpha3.get(alpha2.toUpperCase())
