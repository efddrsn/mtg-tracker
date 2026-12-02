def positive_integer: if type=="number" then .>0 and floor==. else false end;
def nonempty_string: type=="string" and length>0;
def valid_offer:
  (.offer.priceCents|positive_integer) and (.offer.quantity|positive_integer)
  and .offer.currency=="BRL" and .offer.availability=="in_stock"
  and (.offer.url|if type=="string" then startswith("https://") else false end)
  and (.observedAt|nonempty_string)
  and (.storefront.priceText|nonempty_string) and (.storefront.stockText|nonempty_string)
  and .purchase.requested==1 and .purchase.fulfilled==1 and .purchase.totalCents==.offer.priceCents
  and .production.runtime=="catalog" and .production.persisted==true
  and .production.searchVerified==true and .production.purchaseVerified==true
  and .production.stockLimitVerified==true;
([.results[]|select(.result=="verified_sample")]|length) as $verified
| ([.results[].storeId]|sort)==["bazar-bagda","bolsa-infinito","cardtutor","epicone","moxvault"]
and all(.results[]|select(.result=="verified_sample"); valid_offer)
and .summary.complete==true and .summary.targetStores==5 and .summary.minimumVerified==2
and .summary.verified==$verified and $verified>=2 and .summary.acceptanceMet==true
