import {expect,it} from 'vitest';
import {publicProductUrl,publicCatalogUrl,challengeText,stores} from './liga-local-browser.mjs';
it('restricts collection to the selected storefront public product path',()=>{
 const base=stores.cardtutor;
 expect(publicProductUrl('/?view=ecom/item&refid=abc&session=private',base)).toBe(base+'?view=ecom%2Fitem&refid=abc');
 expect(publicProductUrl('https://www.moxvault.com.br/?view=ecom/item&card=1',base)).toBeNull();
 expect(publicProductUrl('/?view=ecom/item&card=1&tcg=2',base)).toBeNull();
 expect(publicProductUrl('/?view=ecom/carrinho',base)).toBeNull();
});
it('follows only observed in-stock Magic catalogue links, rejects hidden or foreign paths',()=>{
 const base=stores.epicone;
 expect(publicCatalogUrl('/?view=ecom/itens&tcg=1&txt_estoque=1&page=2',base)).toContain('page=2');
 expect(publicCatalogUrl('/?view=ecom/itens&tcg=2&txt_estoque=1',base)).toBeNull();
 expect(publicCatalogUrl('/?view=ecom/itens&tcg=1&txt_estoque=1&token=secret',base)).toBeNull();
 expect(challengeText('Sorry, you have been blocked')).toBe(true);
 expect(challengeText('Verify you are human')).toBe(true);
 expect(challengeText('Estoque: 3 unid. R$ 3,00')).toBe(false);
});
