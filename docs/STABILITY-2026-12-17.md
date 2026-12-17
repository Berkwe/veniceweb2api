# DeepSeek 4.1 Flash kararlılık ve hız testi

17 Aralık 2026 · Windows · Node.js 26.15.0 · Yerel OpenAI uyumlu proxy üzerinden canlı Venice istekleri

**Ortanca yanıt süresi Flash 1214'te %42,5, Flash Uncensored'da %33,4 azaldı.** İlk kapsamlı doğrulamada iki model 106/106 adımı geçti ve 94 geçerli araç çağrısı üretti. Kısa bir ek görevde 1214 makbuzu yeni bir sorgu anahtarı olarak kullandı. Bu hata için yaptığım değişiklikten sonraki doğrulamada iki model toplam 98/98 adımı geçti. 74 araç çağrısında eksik, fazladan veya yinelenen çağrı görülmedi. [Ölçüm verileri](benchmarks/deepseek-4.1-2026-12-17.json) ara koşuları ve önceki hataları da içeriyor.

## Aynı 21 görevde hız karşılaştırması

| Model | Başlangıç | İlk tekrar | İkinci tekrar | İki tekrarın ortancası | Ortanca süre azalması | Başlangıç p95 → İki tekrarın p95'i |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Flash 1214 | 1.329 ms | 739 ms | 784 ms | **764,5 ms** | %42,5 | 2.498 → 1.620 ms |
| Flash Uncensored | 2.017 ms | 1.375 ms | 1.195 ms | **1.342,5 ms** | %33,4 | 2.945 → 2.469 ms |

Başlangıç ölçümü bu çalışmanın başındaki kaynak kodla alındı. Her koşuda aynı sentetik girdiler, aynı model kimlikleri ve kapalı düşünme ayarı kullanıldı. Her model dört bağlantılı kayıt okuması, bir makbuz doğrulaması, araçlar açıkken dört doğrudan yanıt, dört zorunlu çağrı, dört çift paralel çağrı ve dört uzun metin sorusu aldı. Tablodaki üç koşunun her birinde iki model de 21/21 geçti. Bir ara koşuda 1214 uzun metnin ilk değerini atladı.

İlk tekrarda katalog sorgusu kaldırılmıştı. İkinci tekrarda ayrıca 1214'ün araç sonucunu değerlendirirken kullandığı yönerge güncellendi. İlk üç sayısal sütun 21'er isteğin ortanca süreleridir. Son üç sütunda iki tekrarın 42 ham süresi birleştirildi. 1214'te toplam süre sırasıyla 32,79, 18,40 ve 23,46 saniyeydi. Uncensored'da 49,33, 31,84 ve 30,02 saniyeydi. İkinci tekrarda en yavaş adımlar sırasıyla 4,51 ve 4,87 saniye sürdü.

Her istek için süre, istemcinin gönderiminden yanıtın tamamlanmasına kadar geçen zamandır. Ortanca çift örneklemde ortadaki iki sürenin ortalamasıyla, p95 sıralı dizinin yukarı yuvarlanmış %95 konumuyla hesaplandı. Başarısız örnekler başarı sayısında ve toplam sürede yer alıyor. Gecikme yüzdeliklerinde başarılı örnekler kullanıldı. Ağ ve sağlayıcı yükü değiştiği için bu oranlar başka bir oturumun hızını garanti etmez.

## Uzun görevler

| Senaryo | Flash 1214 | Flash Uncensored |
| --- | ---: | ---: |
| Karma test | 21/21 | 21/21 |
| 1.011–1.062 mesajlık geçmişte `run_code` | 18/18 | 18/18 |
| Altı depo kaydı, eski anahtarı yenileme ve makbuz | 14/14 | 14/14 |
| Toplam doğrulanmış araç çağrısı | 47 | 47 |
| Depo görevinin ilk doğrulama süresi | 20,87 sn | 23,67 sn |
| Ayrı yanıt denetimi testinde doğru karar | 16/16 | 16/16 |

**Uzun geçmiş.** Başlangıçta 504 çağrı ve sonuç çifti vardı. Her tarihsel çıktıda 48 tekrar kullanıldı. Her turda tek `run_code`, doğru kod, ilk mesajdaki proje kimliğinin açıklamaya taşınması, dolu çağrı kimliği, doğru bitiş nedeni ve tek bir akış sonu beklendi. Modelin ürettiği kod çalıştırılmadı. Sayılar istemcinin gönderdiği geçmişi gösteriyor. Proxy eski `run_code` çıktılarını [AGORA kurallarına](AGORA.md) göre kısalttı. Son iki 18 turluk koşuda biçim tekrarı veya düşürülen çağrı kaydı yoktu.

| Uzun geçmiş ölçümü | Flash 1214 | Flash Uncensored |
| --- | ---: | ---: |
| Katalog sorgusu varken ortanca | 1.674,5 ms | 1.858 ms |
| Doğrudan istekle ortanca | 1.146,5 ms | 1.606 ms |
| Doğrudan istekle en uzun tur | 3.421 ms | 3.518 ms |
| `off` ortancası, 6 tur | 1.099 ms | 1.881,5 ms |
| `adaptive` ortancası, 6 tur | 1.103 ms | 1.578,5 ms |
| `high` ortancası, 6 tur | 1.146,5 ms | 1.585,5 ms |

Uncensored bu 18 turda ayrı düşünme parçaları göndermedi. 1214'te düşünme açık 12 turun 10'unda ayrı parçalar görüldü. Küçük örneklemden düşünme modlarının hız sıralaması çıkarılamaz. İstemcinin açık düşünme tercihi korundu.

**Depo görevi.** 18 araç tanımı arasından modelin önce doğru kaydı okuması, geçersiz anahtarı yenilemesi, iptal satırlarını çıkarması, işaretli miktarları toplaması ve her grubun toplamını bir kez kaydetmesi istendi. Her başarılı adım bir sonraki isteği belirledi. 13 çağrıdan sonra yalnızca beklenen makbuzu döndürmek gerekiyordu. Bütün veriler ve yazma işlemleri simülasyondur. İki sürüm de yerel katalog kontrolü kaldırıldıktan sonraki iki tam denemeyi geçti.

## Sonuç hazırken gereksiz araç çağrısı

Tek sorguluk kısa testte 1214, istenen makbuz ilk araç sonucunda geldiği hâlde yeniden araç çağırdı. Test aracı beklenmeyen çağrıyı çalıştırmadan reddetti. Aynı son adımı geçmişe sabit bir sorgu ekleyerek ayrı ayrı denedim. İlk sekiz kontrolün ardından ölçüme makbuzun yeni anahtar olarak kullanılıp kullanılmadığını da ekledim. İkinci sekiz kontroldeki beş hatanın tamamında makbuz yeni anahtar olarak kullanıldı.

| 1214 üzerinde aynı son adım | Doğru bitiş | Gereksiz çağrı |
| --- | ---: | ---: |
| Önceki yönerge | 7/16 | 9 |
| Önce çıktının başını ve sonunu kontrol et | 15/16 | 1 |
| Nihai yanıtı sonraki araç girdisi olarak kullanma | 15/16 | 1 |
| Tur başına çağrı sayısını yalnızca iş sürerken uygula | 14/16 | 2 |
| Çıktının başını ve sonunu kontrol et, bitiş koşulu sağlandıysa nihai değeri yeni sorguya aktarma | **16/16** | **0** |

İlk iki yönergeyi sekizer denemelik gruplarla eski, yeni, yeni, eski sırasıyla karşılaştırdım. Sonraki üç yönergeyi ayrı ayrı sınadım. Bu küçük örneklem bütün görevlerde hatasız çalışma garantisi vermiyor. Seçilen yönerge 1214'te otomatik araç seçimiyle, doğrudan işlevlerde, görselsiz gerçek araç sonuçlarından sonra uygulanır. Zorunlu çağrılar, kod çalıştırıcıları ve Uncensored bu ek yönergeyi almaz.

**Son doğrulama.** Her modelde karma test (21), depo işlemleri (14), Türkçe karar testi (8) ve ilk hatayı içeren kısa test (6) tekrarlandı. Model başına 49/49 adım ve 37/37 beklenen çağrı doğrulandı. Düzeltme için ek üretim gerekmedi. Makbuz dahil depo görevi 1214'te 14,46, Uncensored'da 21,48 saniye sürdü. Türkçe testte aynı biçimdeki kodun bazen yanıt olarak dönmesi, bazen yeni sorguda kullanılması gerekiyordu. Durum alanı uzun kayıtların başına veya sonuna yerleştirildi. Her iki model de dört bitiş ve dört devam kararının tamamını doğru verdi. Akışlı ve akışsız yanıtlar sınandı.

## Hatalar, hipotezler ve sınamalar

| Belirti | Sınanan açıklama ve değişiklik | Gözlenen sonuç |
| --- | --- | --- |
| 1214 bazen sohbet çalışırken 403 veriyordu | Katalogdaki `usesCredits` işareti aynı görev içinde değişti. Yerel kontrol, istek sohbet servisine ulaşmadan `model_not_free` döndürüyordu. İki Flash 4.1 modeli artık doğrudan sağlayıcıya gidiyor. | Bir depo koşusu ilk 11 doğru adımdan sonra yerel 403 ile kesildi. Değişiklikten sonra ilk 11 adımın ortancası 1.580 → 877 ms oldu. İlk tam koşu 14,47 sn sürdü. Sağlayıcının erişim veya kota hataları hâlâ iletiliyor. |
| Bekleme süresi her çağrıda büyüyordu | Katalog ayrı bir ağ turu gerektiriyordu. Ayrıca doğrudan araçlara yönelik uzun yönerge kısaltıldı. Araç şemaları korundu. | Karma testte ilk sağlayıcı başlığının ortancası 1214 için 1.325 → 735 ms, Uncensored için 1.112 → 420 ms oldu. |
| Yönergeyi kısaltmak her görevi hızlandırmadı | Katalog sorgusu hâlâ açıkken eski ve kısa yönergeler Uncensored'da dönüşümlü çalıştırıldı. | Altışar doğrudan yanıtta 2.095 → 1.877 ms, altışar zorunlu çağrıda 2.256 → 2.278,5 ms görüldü. Büyük hız kazancı tek başına yönergeye bağlanamaz. |
| 1214, 800 satırın ilk değerini atladı | İsteğin tamamının iletildiği doğrulandı. Sıcaklık sıfırda 10/12, varsayılanda 11/12 doğru sonuç verdi. Uzun belgenin başını ve sonunu kontrol eden kısa bir talimat sınandı. | Aynı zor örnekte önce 3/8, talimatla 8/8 geçti. Ek 12 farklı belge de doğruydu. Yalnızca 1214'te, en az 8.192 karakterlik, tek kullanıcı mesajlı, araçsız, görselsiz ve sistem talimatı olmayan girişlere uygulanır. |
| Uncensored bir başarısız derlemeyi başarılı saydı | Sonucu denetleyen modelin çelişkili araç çıktısını önce kontrol etmesi ve kısa karar vermesi istendi. | İlk koşuda 9/10, son koşuda 16/16 doğru sınıflandırma. 1214 son koşuda 16/16 geçti. Ortak ilk 10 örnekte ortanca denetim süresi 1214'te 781,5 → 559,5 ms, Uncensored'da 1.590 → 1.248 ms oldu. |
| Son yanıt bazen gecikiyordu | Uzun logun başındaki kimlikler kırpılabiliyordu. Denetçiye aynı bütçeyle baş ve son veriliyor. Aynı düzeltme tekrar üretilirse döngü duruyor. | Uncensored'da bir ara makbuz yanıtı 15,45 sn sürdü. Son depo koşusunda 3,23 sn sürdü. Ağ etkisini tek başına ayrıştırmak mümkün değildi. |
| Yarım veya hatalı araç girdisi çalıştırılabiliyordu | Bozuk SSE, hatalı UTF-8, kesik metin veya iç içe argüman ve şema uyuşmazlığı ayrı ayrı üretildi. Yarım çağrı iletilmiyor. Düzeltme bütçesi sınırlı. | İç içe örneğin her karakter kesiminde kısalmış argüman iletilmedi. Zorunlu veya tekli çağrı sağlanamazsa hata dönüyor. Geçerli paralel kardeşler korundu. |
| Tekrarlanan araç zarfı işlemi iki kez tetikleyebiliyordu | Ayrı zarflarda aynı ad ve aynı serileştirilmiş argümanlar tekilleştirildi. Tek dizide açıkça istenen tekrarlar korunuyor. | Yerel testler yinelenen zarfı, ayrı paralel işlemleri ve `parallel_tool_calls=false` durumunu doğruladı. |
| Yavaş bağlantı, boş yanıt ve yarım akış | Bekleme sinyali ilk sağlayıcı başlığından önce başlıyor. İstemci kapandığında bekleyen okuma iptal ediliyor. Yavaş okuyucuda yazma hızı sınırlandırılıyor. | 36 saniye geciken yanıt ve 52,5 saniye arayla ikiye bölünen UTF-8 verisi tamamlandı. Geciken 429 ile 120 saniyelik sessizlik hata verdi ve başarı belirteci gönderilmedi. Sonraki 32 istek geçti. |

## Yerel yük testi

Gerçek ağ çağrısı yapmadan aynı on senaryoyu çalıştıran yerel sunucu kullanıldı. İlk kodda 10.000 kontrollü isteğin 3.000'i beklentiyi karşılamadı. Bunlar kasıtlı olarak eklenen kesik argüman, yanlış tür ve bozuk SSE örneklerinin biner tekrarıydı. Bu oran canlı servisin hata oranı olarak yorumlanamaz.

| İstek | Eşzamanlı istemci | Beklenen sonuç | Ortanca | p95 |
| ---: | ---: | ---: | ---: | ---: |
| 10.000 | 24 | 10.000/10.000 | 8 ms | 14 ms |
| 100.000 | 32 | 100.000/100.000 | 8 ms | 14 ms |

İkinci koşuda 100.000 benzersiz istek kimliği ve beklenen 120.000 simüle sağlayıcı çağrısı kaydedildi. Ek 20.000 çağrı iki kurtarma senaryosuna ait. Hata beklenen senaryolarda doğru hatanın iletilmesi başarı sayıldı.

## Tekrarlama

Depo kökünden PowerShell ile çalıştırılabilir. `bench-provider.mjs` canlı hesap üzerinden yalnızca iki Flash modelini kullanır. Her işlem ve son yanıt denetimi aynı model kimliğine bağlıdır. Canlı komutlar hesap kotasına tabidir. Özel istemler veya kişisel dosyalar kullanılmaz.

```powershell
$env:BENCH_EFFORT = 'off'
node scripts/bench-provider.mjs both all 4
node scripts/bench-provider.mjs both all 1
node scripts/bench-provider.mjs deepseek-v4-1-flash-1214 chain-final 16
node scripts/bench-provider.mjs both branch 8
$env:BENCH_EFFORT = $null
node scripts/bench-provider.mjs both ledger 6
node scripts/bench-provider.mjs both review 1
node scripts/bench-local.mjs 10000 24
node scripts/bench-local.mjs 100000 32
node scripts/bench-stream.mjs full
node scripts/report-requests.mjs 1000 --json
```

Belirli bir modeli seçmek için `both` yerine `deepseek-v4-1-flash-1214` veya `deepseek-v4-1-flash-uncensored` kullanılır. Karma testte düşünme ayarı `BENCH_EFFORT=off` idi. Uzun belge için zor örnek `BENCH_LONG_CASE=2` ile tekrar seçilebilir.

Uzun geçmiş testi için ayrı bir terminalde `.\start.ps1` ile proxy'yi başlatıp aşağıdaki komutları ikinci terminalde çalıştırın.

```powershell
$env:BENCH_LINES = '48'
$env:BENCH_MODES = 'off,adaptive,high'
$env:BENCH_MODEL = 'deepseek-v4-1-flash-1214'
node scripts/bench-agora.mjs http://127.0.0.1:3456/v1 18 504
$env:BENCH_MODEL = 'deepseek-v4-1-flash-uncensored'
node scripts/bench-agora.mjs http://127.0.0.1:3456/v1 18 504
```

`start.ps1` tanılama kaydını varsayılan olarak açar. `report-requests.mjs` son iki yapılandırılmış kayıt dosyasını okur. Eksik çağrıyı incelemek için `dropped`, `repaired`, `retries`, `recoveryFailed` ve `toolCalls` sayaçları birlikte değerlendirilmelidir. Bir çağrının ilk denemede elenip sonraki denemede düzelmesi mümkündür. Bir HTTP 200 yanıtı tek başına görevin doğru yapıldığını kanıtlamaz.
