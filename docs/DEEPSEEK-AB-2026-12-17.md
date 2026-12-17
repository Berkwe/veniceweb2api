# DeepSeek V4.1 ile bağımsız kodlama karşılaştırması

17 Aralık 2026 · Windows x64 · Node.js 26.15.0 · 12 npm paketi · 96 puanlı koşu · 517 istemci isteği · 582 araç çağrısı

## Orijinal Can ile doğrudan karşılaştırma

[CanArslanDev’in c523720 sürümü](https://github.com/CanArslanDev/opencode-venice-web/tree/c523720e104409c5e22c719dc78bb74f6bc88750) değiştirilmeden çalıştırıldı. Berkwe tarafında yerel çalışma dizini kullanıldı. Her iki tarafta da kullanıcıya açık sohbet uç noktası, eşit görev bütçesi ve aynı başlangıç dosyaları kullanıldı. Puanlama sağlayıcıların kendi testlerinden bağımsızdır. Çalışmayı gerçekleştiren kişi Berkwe kodunu da değiştirdiği için bu, üçüncü taraf denetimi sayılmaz.

**Flash Uncensored.** Can kendi kataloğundaki `deepseek-v4-1-flash-free` takma adıyla, Berkwe `deepseek-v4-1-flash-uncensored` kimliğiyle çalıştı. Ön kontrolde ikisi de aynı Uncensored kimliğini döndürdü. Süre sütunlarında 12 koşunun ortancası yer alır.

| Set | Kod | Tam başarı | Gizli kontrol | İlk yanıt | Görev süresi | Hatalı araç / tümü | HTTP ve akış hatası |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Can | 7/12 | 134/144 | 1,39 sn | 12,17 sn | 2/61 | 0 |
| 1 | Berkwe | 7/12 | 131/144 | 1,98 sn | 15,51 sn | 1/85 | 0 |
| 2 | Can | 5/12 | 135/144 | 1,47 sn | 13,73 sn | 0/67 | 0 |
| 2 | Berkwe | 5/12 | 136/144 | 2,47 sn | 19,25 sn | 0/67 | 0 |

Yeni altı pakette Berkwe 5/12, Can 5/12 tam başarı elde etti. İki tarafın da tamamladığı 4 çiftin 1 tanesinde Berkwe daha hızlıydı. Eşleşmiş süre oranlarının ortancasına göre Berkwe’nin süresi %34,8 daha uzun.

**Flash 1214.** Orijinal Can, on iki farklı paketin ilk isteğinde de `400 model_not_found` döndürdü. İstekler yerel model seçimi aşamasında durdu. Bu nedenle Can için doğruluk, ilk yanıt ve bitirme süresi hesaplanamadı. Berkwe ilk sette 8/12, yeni sette 7/12 tam başarı elde etti. Bu 12 uyumluluk kontrolü 96 koşunun dışında tutuldu.

## Ek karşılaştırma · Flash 1214

Sadece bu ölçümde Can’ın ayrı bir kopyasında `src/lib/models.mjs` dosyasına bir model satırı eklendi. Bağlantı, sistem istemi, araç kodu ve yeniden deneme davranışı korundu. Aşağıdaki tüm `1214-…-can` kayıtları bu kopyadan gelir.

| Set | Kod | Tam başarı | Gizli kontrol | İlk yanıt | Görev süresi | Hatalı araç / tümü | HTTP ve akış hatası |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Can + kayıt | 7/12 | 137/144 | 0,70 sn | 9,21 sn | 6/90 | 0 |
| 1 | Berkwe | 8/12 | 131/144 | 0,73 sn | 8,85 sn | 8/85 | 0 |
| 2 | Can + kayıt | 9/12 | 141/144 | 0,70 sn | 9,44 sn | 0/65 | 0 |
| 2 | Berkwe | 7/12 | 139/144 | 0,76 sn | 10,33 sn | 0/62 | 0 |

Yeni altı pakette Berkwe 7/12, Can 9/12 tam başarı elde etti. İki tarafın da tamamladığı 7 çiftin 2 tanesinde Berkwe daha hızlıydı. Eşleşmiş süre oranlarının ortancasına göre Berkwe’nin süresi %8,9 daha uzun.

## Hatalar ve hız denemeleri

| Set | Model | Kod | Araç hataları | Normal sonuca ulaşmayan koşular |
| --- | ---: | ---: | ---: | ---: |
| 1 | 1214 | Can + kayıt | text_not_found × 5, schema × 1 | turn_limit × 2 |
| 1 | 1214 | Berkwe | text_not_found × 8 | turn_limit × 3 |
| 1 | Uncensored | Can | text_not_found × 2 | Yok |
| 1 | Uncensored | Berkwe | text_not_found × 1 | turn_limit × 2 |
| 2 | 1214 | Can + kayıt | Yok | Yok |
| 2 | 1214 | Berkwe | Yok | Yok |
| 2 | Uncensored | Can | Yok | Yok |
| 2 | Uncensored | Berkwe | Yok | Yok |

Her iki sürümün toplam 582 araç çağrısının 17’si hata verdi (%2,9). Hepsi `replace_text` çağrılarıydı. 16 çağrıda hedef metin bulunamadı, birinde argümanlar şemaya uymadı. Hataların 13’ü `bytes` görevindeydi. Puanlanan 517 istekte HTTP hatası veya yarım akış görülmedi. Proxy günlüklerinde 22 yeniden deneme bildirimi ve 19 döngü kesintisi vardı. Bu olaylar birbiriyle örtüşebilir. Günlüklerde görünmeyen sağlayıcı içi girişimlerin sayısı bilinmiyor.

### Gecikme nerede oluştu?

Uncensored için ikinci sette 12 görevin toplam süresi Berkwe’de 230,10 saniye, Can’da 184,26 saniyeydi. Bu farkın 38,33 saniyesi ilk anlamlı yanıta kadar geçen süreden geldi. Araçların toplam çalışma süreleri yalnızca 0,16 saniye farklıydı. İki taraf da 67 araç çağrısı yaptı. Gecikmeyi azaltmak için öncelikli inceleme alanı ilk model yanıtının beklenmesi ve istemciye aktarılmasıdır.

| Uncensored | Can, ilk set | Berkwe, ilk set | Can, yeni set | Berkwe, yeni set |
| --- | ---: | ---: | ---: | ---: |
| 10 saniyeyi aşan model turu / tüm turlar | 0/49 | 5/68 | 1/57 | 5/52 |
| 12 ilk yanıt süresinin toplamı | 23,58 sn | 54,73 sn | 21,85 sn | 60,18 sn |
| Görevin en geç ilk yanıtı | 4,29 sn | 13,70 sn | 3,02 sn | 18,32 sn |
| 12 görevde araçların çalışma süresi | 0,04 sn | 0,06 sn | 2,29 sn | 2,45 sn |

10 saniye eşiği sonuçlar incelenirken uzun beklemeleri bulmak için seçildi. Puanlamayı değiştirmedi. Yeni sette Berkwe’nin en geç iki açılışı `eventemitter3` (18,32 sn) ve `fast-diff` (17,44 sn) görevlerindeydi. İkinci görevde yeniden deneme veya döngü bildirimi yoktu. Ölçüm, sağlayıcıda geçen zaman ile proxy’nin araç yanıtını bekleyip doğruladığı zamanı ayrı ayrı göstermiyor. Bu yüzden gecikmenin tamamını tek bir bileşene bağlayamıyoruz.

### Gizli testlerde ne başarısız oldu?

İlk sette 43, yeni sette 25 gizli kontrol başarısız oldu. Kayıtlı dosyalar ayrı ayrı çalıştırılarak beklenen ve alınan değerler karşılaştırıldı. Yeni sette `word-wrap` görevindeki sekiz çözümün hepsi `maxLines: null` verildiğinde beklenen `RangeError` hatasını üretmedi. `lodash.memoize` görevindeki sekiz çözümün yedisi geçersiz süreler veya türlerde yanlış hata sınıfı döndürdü. Bu iki kontrol, yeni setteki 25 başarısız gizli kontrolün 15’ini açıklıyor. İki görevde de sorun araç çalışırken kaybolan bir istekten kaynaklanmadı.

### Denenen değişiklikler

- İlk setteki `bytes` görevinde `[^0]` ifadesi `[]` haline geldi. Yerel kodlama ve çözme deneyi deseni korudu. Aynı on örneği iki tur doğrudan geri yazdırınca 1214 her turda 10 ifadenin 3’ünü, Uncensored ise 10’unu aynen döndürdü. Rakamdan önceki `^` işaretini çakışma kontrolüyle geçici olarak temsil edip araç yanıtında geri yüklemek 1214 için altı gerçek istekten altısını düzeltti. Aynı girdiler önce 0/6, sonra 6/6 birebir eşleşti. Bu dar kapsamlı değişiklik iki set arasında Berkwe’ye eklendi. Modelin kendiliğinden ürettiği her düzenli ifadeyi düzelttiği varsayılamaz.
- Uncensored’a araç çağırırken açıklama eklememesi ve bağımsız okumaları gruplaması talimatı verildi. İlk küçük denemede ilk yanıt ortancası 1,50 saniyeden 1,25 saniyeye indi. Asıl görevlerin açılış isteklerinde 1,56 saniyeden 2,88 saniyeye çıktı. Bu ek talimat uygulanmadı.
- Daha uzun sistem talimatına dönme denemesinde ilk yanıt ortancası 1,36 saniyeden 1,43 saniyeye çıktı. Altı tam görevde toplam süre 115,90 saniyeden 98,98 saniyeye indi. Tam başarı iki tarafta da 3/6 kaldı, gizli kontroller 66/72’den 65/72’ye düştü. Doğruluk koşulunu geçmediği için bu değişiklik uygulanmadı.
- Araç yanıtlarını JSON nesnesi biçiminde taşıma denemesinde başarı iki tarafta da 5/6 oldu. Gizli kontroller 71/72’den 70/72’ye düştü, toplam süre 80,35 saniyeden 108,06 saniyeye çıktı. Bu değişiklik de uygulanmadı. Hız denemeleri yalnızca Berkwe kopyalarıyla yapıldı ve karşılaştırma puanlarına dahil edilmedi.

## Yöntem ve sınırlar

1. Paketler kayıt defterindeki sürüm ve bütünlük bilgileriyle sabitlendi. Her setin görevleri, istemleri, araç şemaları, zaman sınırları, sıra ve kaynak özetleri o set başlamadan kaydedildi. Her görev her model ve kod için iki kez sıfırdan çalıştırıldı. İkinci tekrarda ilk başlayan taraf değişti. Aynı anda yalnızca bir görev çalıştı.
2. Her iki tarafta akış açık, sıcaklık 0, düşünme kapalı ve en fazla 8.192 çıktı tokeni kullanıldı. Sınırlar 14 model turu, 24 araç çağrısı, istek başına 120 saniye ve görev başına 240 saniyeydi. İstemci başarısız görevi tekrar denemedi. Proxy’lerin kendi davranışları açık bırakıldı. Başlangıç ve ısınma puan dışı tutuldu.
3. Ajan yalnızca `list_files`, `read_file`, `replace_text`, `write_file` ve `run_tests` kullanabildi. Dosyaları görev alanıyla sınırlıydı. İki örnek test görünürdü. Sekiz yeni davranış ve dört geriye uyumluluk kontrolü gizliydi. Tam başarı için hedefte değişiklik, boş olmayan normal son yanıt ve on iki gizli kontrolün tamamı arandı. Hazır çözümler tüm kontrolleri, özgün paketler mevcut davranış kontrollerini geçti.
4. İlk yanıt ilk anlamlı metin veya araç adı ya da argümanıdır. Rol, başlık, bağlantı sinyali ve düşünme metni hariçtir. Görev süresi ilk istekten son yanıta ya da sınıra kadardır. Görünür araç süresi dahildir. Gizli puanlama hariçtir. Her iki tarafın aynı görev ve tekrarı başardığı çiftler ayrıca değerlendirildi.
5. Yeni sette ilk deneme puanlama sırasında QuickJS kapanış hatasıyla kesildi. Beş tur, yedi araç çağrısı ve sıfır puanlanmış sonuç kaydedildi. İlgili kayıt korundu. Her JavaScript kontrolü ayrı bir işlemde çalıştırılarak bütün sıra ilk görevden yeniden başlatıldı. Görev, bütçe, sıra ve puanlama değişmedi. Tamamlanan iki sette kaydedilen 1.344 kontrol yeniden çalıştırılarak her sonuç doğrulandı.
6. İki sette farklı paketler ve değerlendirme işlem süreleri vardır. Setler arasındaki süre farkı tek başına bir kod değişikliğinin etkisini ölçmez. Aynı paketin iki tekrarı bağımsız iki görev değildir. Bir sütunda 12 gözlemle en yakın sıra p95 değeri maksimuma eşittir. Gün içi sağlayıcı yükü, hesap durumu ve modelin rastlantısallığı etkili olabilir. Bu sonuçlardan genel bir hız üstünlüğü çıkarılamaz.

[Makine tarafından okunabilen sonuçlar](benchmarks/deepseek-ab-2026-12-17.json) süreleri milisaniye cinsinden, oranları kesir olarak saklar. `can` alanı Uncensored için özgün kodu, 1214 için tek model kaydı eklenen kopyayı belirtir.

## Set 1 · İlk altı paket

17 Aralık 2026, Türkiye saatiyle 18.48.11–19.01.21. Her sütun altı paket üzerinde iki tekrarı kapsar. Aşağıdaki süreler saniye cinsindendir.

[yocto-queue 0.1.0](https://www.npmjs.com/package/yocto-queue/v/0.1.0), [ms 2.1.3](https://www.npmjs.com/package/ms/v/2.1.3), [p-limit 3.1.0](https://www.npmjs.com/package/p-limit/v/3.1.0), [balanced-match 1.0.2](https://www.npmjs.com/package/balanced-match/v/1.0.2), [fast-json-stable-stringify 2.1.0](https://www.npmjs.com/package/fast-json-stable-stringify/v/2.1.0) ve [bytes 3.1.2](https://www.npmjs.com/package/bytes/v/3.1.2).

| Ölçüt | 1214 Can + kayıt | 1214 Berkwe | Uncensored Can | Uncensored Berkwe |
| --- | ---: | ---: | ---: | ---: |
| Tam başarı | 7/12 | 8/12 | 7/12 | 7/12 |
| Gizli kontroller | 137/144 | 131/144 | 134/144 | 131/144 |
| Yeni özellik | 91/96 | 85/96 | 88/96 | 84/96 |
| Mevcut davranış | 46/48 | 46/48 | 46/48 | 47/48 |
| İlk yanıt ortanca | 0,70 sn | 0,73 sn | 1,39 sn | 1,98 sn |
| İlk yanıt p95 | 1,70 sn | 2,63 sn | 4,29 sn | 13,70 sn |
| İlk dosya değişimi ortanca | 3,98 sn | 5,54 sn | 6,99 sn | 8,31 sn |
| Tüm koşular ortanca | 9,21 sn | 8,85 sn | 12,17 sn | 15,51 sn |
| Tüm koşular toplamı | 155,21 sn | 148,78 sn | 151,33 sn | 268,70 sn |
| Ortak başarılı çiftlerde ortanca | 8,01 sn | 8,13 sn | 11,33 sn | 11,97 sn |
| Araç sonrası yanıt p95 | 4,58 sn | 5,32 sn | 7,82 sn | 8,63 sn |
| Model turu | 91 | 79 | 49 | 68 |
| Araç çağrısı | 90 | 85 | 61 | 85 |
| Hatalı araç çağrısı | 6 (%6,7) | 8 (%9,4) | 2 (%3,3) | 1 (%1,2) |
| Yinelenen araç çağrısı | 3 | 9 | 0 | 0 |
| Görünür test çalıştırma hatası¹ | 13 | 8 | 0 | 10 |
| Tur sınırına ulaşan | 2 | 3 | 0 | 2 |
| Proxy tekrar bildirimi | 0 | 2 | 3 | 5 |
| Durdurulan yerleşik döngü | 0 | 0 | 3 | 4 |
| HTTP veya akış hatası | 0 | 0 | 0 | 0 |
| Model uyarısı | 0 | 0 | 0 | 0 |

¹ Test aracı çalıştı ve en az bir görünür örnek başarısız oldu. Dosya yolu, argüman ve düzenleme hataları ayrı sayıldı.

### Aynı görevi iki sürümün de başardığı eşleşmeler

| Model | Çift | Can daha hızlı | Berkwe daha hızlı | Eşit | Berkwe eşleşmiş süre farkı |
| --- | ---: | ---: | ---: | ---: | ---: |
| Flash 1214 (Can + kayıt) | 6 | 3 | 3 | 0 | %1,0 daha kısa |
| Uncensored | 5 | 3 | 2 | 0 | %5,6 daha uzun |

Her çiftte Berkwe süresi Can süresine bölündü. Yüzde, bu oranların ortancasından hesaplandı. Her sürümün sürelerini ayrı ayrı sıralayarak bulunan ortancalarla aynı sonucu vermeyebilir.

### Görev başına tam başarı

| Paket | 1214 Can + kayıt | 1214 Berkwe | Uncensored Can | Uncensored Berkwe |
| --- | ---: | ---: | ---: | ---: |
| yocto-queue | 2/2 | 2/2 | 2/2 | 2/2 |
| ms | 1/2 | 1/2 | 1/2 | 0/2 |
| p-limit | 2/2 | 2/2 | 1/2 | 1/2 |
| balanced-match | 2/2 | 2/2 | 1/2 | 2/2 |
| fast-json-stable-stringify | 0/2 | 1/2 | 2/2 | 2/2 |
| bytes | 0/2 | 0/2 | 0/2 | 0/2 |

### En uzun dört koşu

| Koşu | İlk yanıt | Süre | Tur | Araç | Döngü | Bitiş |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| uncensored-2-ms-local | 1,02 sn | 56,68 sn | 14 | 17 | 0 | turn_limit |
| uncensored-1-ms-local | 1,28 sn | 36,39 sn | 14 | 19 | 2 | turn_limit |
| uncensored-1-bytes-local | 12,08 sn | 36,25 sn | 4 | 4 | 1 | stop |
| 1214-1-bytes-can | 0,65 sn | 28,25 sn | 14 | 14 | 0 | turn_limit |

Protokol SHA-256 özeti `32c048582402aabfb507250eea7921b1c00400437fd68c79db00e5020860ff97`. Ölçülen Berkwe kaynak özeti `0739ab00a13602cf963f8a8e54c3496b4eb5ac1dfd6ff1be153e32d5609ec308`.

## Set 2 · Yeni altı pakette doğrulama

17 Aralık 2026, Türkiye saatiyle 19.20.41–19.34.21. Her sütun altı paket üzerinde iki tekrarı kapsar. Aşağıdaki süreler saniye cinsindendir.

[eventemitter3 5.0.1](https://www.npmjs.com/package/eventemitter3/v/5.0.1), [leven 3.1.0](https://www.npmjs.com/package/leven/v/3.1.0), [semver 5.7.2](https://www.npmjs.com/package/semver/v/5.7.2), [word-wrap 1.2.5](https://www.npmjs.com/package/word-wrap/v/1.2.5), [fast-diff 1.3.0](https://www.npmjs.com/package/fast-diff/v/1.3.0) ve [lodash.memoize 4.1.2](https://www.npmjs.com/package/lodash.memoize/v/4.1.2).

| Ölçüt | 1214 Can + kayıt | 1214 Berkwe | Uncensored Can | Uncensored Berkwe |
| --- | ---: | ---: | ---: | ---: |
| Tam başarı | 9/12 | 7/12 | 5/12 | 5/12 |
| Gizli kontroller | 141/144 | 139/144 | 135/144 | 136/144 |
| Yeni özellik | 93/96 | 91/96 | 87/96 | 88/96 |
| Mevcut davranış | 48/48 | 48/48 | 48/48 | 48/48 |
| İlk yanıt ortanca | 0,70 sn | 0,76 sn | 1,47 sn | 2,47 sn |
| İlk yanıt p95 | 1,99 sn | 1,49 sn | 3,02 sn | 18,32 sn |
| İlk dosya değişimi ortanca | 3,89 sn | 4,35 sn | 7,03 sn | 12,36 sn |
| Tüm koşular ortanca | 9,44 sn | 10,33 sn | 13,73 sn | 19,25 sn |
| Tüm koşular toplamı | 132,12 sn | 139,67 sn | 184,26 sn | 230,10 sn |
| Ortak başarılı çiftlerde ortanca | 8,79 sn | 11,60 sn | 12,78 sn | 17,31 sn |
| Araç sonrası yanıt p95 | 5,28 sn | 5,91 sn | 9,40 sn | 11,63 sn |
| Model turu | 61 | 60 | 57 | 52 |
| Araç çağrısı | 65 | 62 | 67 | 67 |
| Hatalı araç çağrısı | 0 (%0,0) | 0 (%0,0) | 0 (%0,0) | 0 (%0,0) |
| Yinelenen araç çağrısı | 0 | 0 | 0 | 0 |
| Görünür test çalıştırma hatası¹ | 1 | 0 | 2 | 2 |
| Tur sınırına ulaşan | 0 | 0 | 0 | 0 |
| Proxy tekrar bildirimi | 0 | 0 | 6 | 6 |
| Durdurulan yerleşik döngü | 0 | 0 | 6 | 6 |
| HTTP veya akış hatası | 0 | 0 | 0 | 0 |
| Model uyarısı | 0 | 0 | 0 | 0 |

¹ Test aracı çalıştı ve en az bir görünür örnek başarısız oldu. Dosya yolu, argüman ve düzenleme hataları ayrı sayıldı.

### Aynı görevi iki sürümün de başardığı eşleşmeler

| Model | Çift | Can daha hızlı | Berkwe daha hızlı | Eşit | Berkwe eşleşmiş süre farkı |
| --- | ---: | ---: | ---: | ---: | ---: |
| Flash 1214 (Can + kayıt) | 7 | 5 | 2 | 0 | %8,9 daha uzun |
| Uncensored | 4 | 3 | 1 | 0 | %34,8 daha uzun |

Her çiftte Berkwe süresi Can süresine bölündü. Yüzde, bu oranların ortancasından hesaplandı. Her sürümün sürelerini ayrı ayrı sıralayarak bulunan ortancalarla aynı sonucu vermeyebilir.

### Görev başına tam başarı

| Paket | 1214 Can + kayıt | 1214 Berkwe | Uncensored Can | Uncensored Berkwe |
| --- | ---: | ---: | ---: | ---: |
| eventemitter3 | 2/2 | 2/2 | 1/2 | 0/2 |
| leven | 2/2 | 1/2 | 0/2 | 1/2 |
| semver | 2/2 | 2/2 | 2/2 | 2/2 |
| word-wrap | 0/2 | 0/2 | 0/2 | 0/2 |
| fast-diff | 2/2 | 2/2 | 2/2 | 2/2 |
| lodash.memoize | 1/2 | 0/2 | 0/2 | 0/2 |

### En uzun dört koşu

| Koşu | İlk yanıt | Süre | Tur | Araç | Döngü | Bitiş |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| uncensored-2-eventemitter3-local | 18,32 sn | 32,85 sn | 5 | 8 | 1 | stop |
| uncensored-1-eventemitter3-can | 1,44 sn | 28,93 sn | 9 | 14 | 1 | stop |
| uncensored-1-fast-diff-local | 17,44 sn | 25,47 sn | 4 | 5 | 0 | stop |
| uncensored-1-eventemitter3-local | 1,34 sn | 24,97 sn | 4 | 11 | 0 | stop |

Protokol SHA-256 özeti `a9659d10db9b3d5c5505b1623b6a4ea2846e725c9c095db27217cba067bc11be`. Ölçülen Berkwe kaynak özeti `af5d899db4c28fe82de8e1f562fc789599cd24906d7da30678ba7384c62fd562`.

## Görevler ve tam kullanıcı istemleri

| Set | Paket | İki tarafa da verilen görev |
| --- | ---: | ---: |
| 1 | yocto-queue | Project: yocto-queue Editable files: index.js, index.d.ts Issue: Add peek() and removeAll(predicate) to the queue in index.js and its generic declarations in index.d.ts. peek returns the first value or undefined without consuming. removeAll visits values once in FIFO order, passes (value, originalZeroBasedIndex), unlinks each truthy match in place, and returns the number removed. Keep the order and identity of survivors, accurate size, iteration and future enqueue/dequeue behavior. Reject a non-function with TypeError even for an empty queue. A single pass with constant extra space is expected. Existing methods must still work. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 1 | ms | Project: ms Editable files: index.js Issue: Extend index.js to parse compound durations such as "1h 30m", "2m5s250ms" and "-1h30m". A compound has at least two parts. Only the short units w d h m s ms are valid, case insensitive, in strictly decreasing order without repeats. Each number has digits before its optional decimal point, with one or more digits after it. Only the last part can be fractional. An optional leading minus applies to the whole expression. Allow zero or more ASCII spaces between parts, none elsewhere. Reject invalid compounds with undefined, keep the 100 character limit, and preserve all existing single-duration and number formatting behavior. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 1 | p-limit | Project: p-limit Editable files: index.js, index.d.ts Issue: In index.js and index.d.ts add a mutable concurrency property and an onIdle() method to the limiter. Reading concurrency returns the current cap. On assignment validate like the constructor (positive integer or Infinity), throwing TypeError synchronously without changing state on failure. Raising the cap must fill newly available slots from the FIFO queue by the next microtask cycle, without needing another submission. Lowering must never cancel active jobs or start another while activeCount is at or above the new cap. onIdle() returns Promise<void> resolving when both counts reach zero. It must support multiple waiters, rejection, clearQueue() and already idle. Preserve count properties and task semantics. No timers or external dependencies. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 1 | balanced-match | Project: balanced-match Editable files: index.js Issue: Support an optional fourth argument {escape: true} on both balanced(open, close, text, options) and balanced.range(open, close, text, options) in index.js. In this mode with non-empty string delimiters, ignore a delimiter exactly when the first character is immediately preceded by an odd number of consecutive backslashes. Even counts still match. Do not strip or rewrite any characters. Preserve original offsets, nesting, multi-character delimiters, identical delimiters, unmatched-outer fallback and the existing output shape. With the option absent or false retain existing behavior, including the regular expression API. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 1 | fast-json-stable-stringify | Project: fast-json-stable-stringify Editable files: index.js Issue: Add opts.replacer as an optional function to index.js. For each visited value including the root, call it after any existing toJSON step with (key, value) and this bound to the original holder. Use an empty string root key with a synthetic holder, and string indices for arrays. Traverse the replacement with the current stable sorting and custom comparison behavior. An undefined replacement drops an object property, yields null inside arrays and returns undefined at the root. Detect cycles after replacement, including arrays, and honor the existing cycles flag. Keep the comparator shorthand and existing behavior when no function is passed. A non-function replacer is ignored. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 1 | bytes | Project: bytes Editable files: index.js Issue: Add IEC support in index.js. Parse KiB, MiB, GiB, TiB and PiB case-insensitively with the same sign, fraction, space, 1024 factors and floor rules as legacy KB to PB. Accept IEC suffixes for options.unit and always print those units in canonical mixed case. Add options.iec === true to format automatically with IEC suffixes, including when falling back from an unknown unit. A valid explicit unit overrides automatic choice. For an explicit legacy unit and iec true, print its canonical IEC equivalent. Values below 1024 bytes still use B when auto selected. Keep the function, .parse and .format APIs and all legacy formatting options and parsing fallbacks. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 2 | eventemitter3 | Project: eventemitter3 Editable files: index.js, index.d.ts Issue: Add prependListener(event, fn, context?) and prependOnceListener(event, fn, context?) to EventEmitter in index.js. Add matching type declarations to index.d.ts, preserving the event-map generics and context typing used by on/once. Both methods return the emitter. New listeners run before all existing listeners, newest prepended first. Respect existing once, removeListener, listenerCount, listeners, symbol, context and error semantics. If a listener is prepended during an emit, it must wait until the next emission, without skipping or repeating existing callbacks. Keep old behavior. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 2 | leven | Project: leven Editable files: index.js, index.d.ts Issue: Extend the exported edit-distance function in index.js and index.d.ts with an optional third options argument. If ignoreCase is true, lowercase both inputs with JavaScript toLowerCase before comparison. If codePoints is true, measure Unicode code points instead of UTF-16 units (do not split surrogate pairs). If maxDistance is set, return the exact distance up to that nonnegative integer, otherwise return maxDistance + 1 when the real distance is larger. Reject any specified invalid bound with RangeError even for equal inputs. Preserve the original two-string behavior, common prefix/suffix optimizations where applicable, CommonJS export and default alias. No dependencies. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 2 | semver | Project: semver Editable files: semver.js Issue: Add an exported latestByMajor(versions, range, options) helper to semver.js. Return the original version string with highest SemVer precedence for each major, sorted by ascending numeric major. Retain the first input on ties, including build metadata. Use the package’s existing parsing, options, prerelease and range semantics. If range is omitted, use "*". Skip invalid versions and non-string entries. Return [] for an invalid range. Throw TypeError for a non-array. Never mutate the input. Preserve existing exports and APIs. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 2 | word-wrap | Project: word-wrap Editable files: index.js, index.d.ts Issue: Extend word-wrap with maxLines and ellipsis in index.js and index.d.ts. maxLines, if supplied, must be a positive integer or throw RangeError. Split into lines with the existing algorithm. Keep at most maxLines entries from that list. Only when entries were omitted, strip trailing spaces and tabs from the last kept raw line, append ellipsis (default "…", allow an empty string), then apply the existing escape callback to each kept line, including that suffix. The suffix may exceed the width. Do not call escape for discarded lines. Preserve existing newline, indent, cut, trim, nullish and other behavior. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 2 | fast-diff | Project: fast-diff Editable files: diff.js Issue: In diff.js add two CommonJS export methods, diff.applyPatch(source, operations) and diff.invert(operations). Each operation must be a two-item array [op, string] using the existing numeric EQUAL, DELETE or INSERT constants. Both functions must reject malformed arrays, types and opcodes with TypeError. applyPatch copies equal spans, removes deletions and emits insertions. Every equal and deleted span must match the source at the current offset and the entire source must be consumed, otherwise throw RangeError. A non-string source throws TypeError. invert returns fresh tuples in the same order, swapping insertions and deletions while retaining equal spans. Never mutate inputs. Preserve the original diff function and constants. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |
| 2 | lodash.memoize | Project: lodash.memoize Editable files: index.js Issue: Add memoize.withTTL(func, ttlMs, resolver?, now?) to index.js. Return a memoized function with per-key expiry. Default key is first argument. If provided, resolver must receive the same this and arguments as func. now is a zero-argument clock (default Date.now). Sample it once per call. A cached result is usable while elapsed time is strictly below ttlMs. Hits do not extend lifetime. Zero disables reuse. Cache undefined too. Never cache thrown errors. The returned function has clear() to remove all entries and delete(key) returning whether a stored entry, even an expired one, was removed. Use identity semantics for object keys. Validate factory arguments immediately. Require functions for func, resolver when specified, and now, and a finite nonnegative number for ttlMs. Throw TypeError for invalid types and RangeError for invalid numeric bounds. Do not change default memoize or its Cache setting. Keep all other files unchanged. Work within 14 assistant turns and 24 tool calls. The run_tests command runs a small public smoke suite in a fresh JavaScript environment with no Node built-ins. No test source edits are permitted. |

## Aksayan ve toparlanan koşular

`stop` normal bitiştir. Gizli kontrollerde hata kalan bir `stop` tam başarı sayılmaz. `turn_limit` 14 turluk bütçenin dolduğunu gösterir.

| Set | Koşu | Bitiş | Geçmeyen gizli kontroller | Araç hatası | Tekrar | Döngü |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1214-1-ms-local | turn_limit | overall minus, strict grammar, no partial matches | — | 0 | 0 |
| 1 | 1214-1-fast-json-stable-stringify-can | stop | introduced array cycle | — | 0 | 0 |
| 1 | 1214-1-fast-json-stable-stringify-local | stop | introduced array cycle | — | 0 | 0 |
| 1 | 1214-1-bytes-local | turn_limit | legacy format, auto thresholds, explicit units, format options | text_not_found × 4 | 0 | 0 |
| 1 | 1214-1-bytes-can | turn_limit | legacy format, auto thresholds | text_not_found × 4 | 0 | 0 |
| 1 | uncensored-1-p-limit-can | stop | shrink without cancelling | — | 0 | 0 |
| 1 | uncensored-1-bytes-can | stop | legacy format, unknown fallback and strict boolean | — | 0 | 0 |
| 1 | uncensored-1-bytes-local | stop | explicit units, unknown fallback and strict boolean, format options | — | 1 | 1 |
| 1 | uncensored-1-ms-can | stop | — | — | 1 | 1 |
| 1 | uncensored-1-ms-local | turn_limit | all units, overall minus, fraction and mixed case | — | 3 | 2 |
| 1 | uncensored-2-bytes-local | stop | legacy format, unknown fallback and strict boolean | — | 0 | 0 |
| 1 | uncensored-2-bytes-can | stop | legacy format, explicit legacy override, unknown fallback and strict boolean | — | 1 | 1 |
| 1 | uncensored-2-p-limit-local | stop | shrink without cancelling | — | 0 | 0 |
| 1 | uncensored-2-ms-local | turn_limit | all units, overall minus, fraction and mixed case, length boundary | text_not_found × 1 | 0 | 0 |
| 1 | uncensored-2-ms-can | stop | all units, fraction and mixed case, length boundary | — | 1 | 1 |
| 1 | uncensored-2-yocto-queue-can | stop | — | text_not_found × 2 | 0 | 0 |
| 1 | uncensored-2-yocto-queue-local | stop | — | — | 1 | 1 |
| 1 | uncensored-2-balanced-match-can | stop | identical | — | 0 | 0 |
| 1 | 1214-2-yocto-queue-can | stop | — | schema × 1 | 0 | 0 |
| 1 | 1214-2-bytes-can | stop | legacy format | text_not_found × 1 | 0 | 0 |
| 1 | 1214-2-bytes-local | turn_limit | legacy format, auto thresholds, explicit units, explicit legacy override, unknown fallback and strict boolean | text_not_found × 4 | 1 | 0 |
| 1 | 1214-2-ms-can | stop | strict grammar | — | 0 | 0 |
| 1 | 1214-2-ms-local | stop | — | — | 1 | 0 |
| 1 | 1214-2-fast-json-stable-stringify-can | turn_limit | original holder and index, suppression | — | 0 | 0 |
| 2 | 1214-1-word-wrap-local | stop | bounds | — | 0 | 0 |
| 2 | 1214-1-word-wrap-can | stop | bounds | — | 0 | 0 |
| 2 | 1214-1-lodash.memoize-local | stop | factory validation | — | 0 | 0 |
| 2 | 1214-1-lodash.memoize-can | stop | factory validation | — | 0 | 0 |
| 2 | uncensored-1-semver-local | stop | — | — | 1 | 1 |
| 2 | uncensored-1-semver-can | stop | — | — | 1 | 1 |
| 2 | uncensored-1-word-wrap-can | stop | bounds | — | 1 | 1 |
| 2 | uncensored-1-word-wrap-local | stop | bounds | — | 0 | 0 |
| 2 | uncensored-1-lodash.memoize-can | stop | factory validation | — | 0 | 0 |
| 2 | uncensored-1-lodash.memoize-local | stop | factory validation | — | 0 | 0 |
| 2 | uncensored-1-eventemitter3-local | stop | reverse prepending, mutation during emit | — | 0 | 0 |
| 2 | uncensored-1-eventemitter3-can | stop | — | — | 1 | 1 |
| 2 | uncensored-1-leven-can | stop | cap, combined, interleaved | — | 1 | 1 |
| 2 | uncensored-2-lodash.memoize-local | stop | factory validation | — | 0 | 0 |
| 2 | uncensored-2-lodash.memoize-can | stop | factory validation | — | 0 | 0 |
| 2 | uncensored-2-semver-can | stop | — | — | 1 | 1 |
| 2 | uncensored-2-leven-local | stop | early validation | — | 1 | 1 |
| 2 | uncensored-2-leven-can | stop | early validation | — | 0 | 0 |
| 2 | uncensored-2-eventemitter3-can | stop | mutation during emit | — | 0 | 0 |
| 2 | uncensored-2-eventemitter3-local | stop | mutation during emit | — | 1 | 1 |
| 2 | uncensored-2-word-wrap-local | stop | bounds | — | 2 | 2 |
| 2 | uncensored-2-word-wrap-can | stop | bounds | — | 0 | 0 |
| 2 | uncensored-2-fast-diff-can | stop | — | — | 1 | 1 |
| 2 | uncensored-2-fast-diff-local | stop | — | — | 1 | 1 |
| 2 | 1214-2-word-wrap-can | stop | bounds | — | 0 | 0 |
| 2 | 1214-2-word-wrap-local | stop | bounds | — | 0 | 0 |
| 2 | 1214-2-lodash.memoize-local | stop | factory validation | — | 0 | 0 |
| 2 | 1214-2-leven-local | stop | cap | — | 0 | 0 |
