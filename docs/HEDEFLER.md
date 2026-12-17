# Sonraki sürüm için hedefler

18 Aralık 2026 · Beklemede · [0.1.5 ölçümleri](SPEED-2026-12-18.md)

Kullanıcı yeni hız deneylerini sonraya bıraktı. 0.1.5 içindeki varsayılan
yollar Flash 1214 için `classic`, Flash Uncensored için `agent` olarak kaldı.

## Başarı ölçütü

Önceliği gerçek bir kodlama görevinin toplam süresini belirgin biçimde
kısaltabilecek değişikliklere ver. Önceki hedef en az 1,50 kat hızdı.
Bu, aynı işin süresinin üçte bir azalması demektir. 2 kat hız ise sürenin
yarıya inmesidir. Aynı görevi iki sürümün de doğru bitirdiği çiftlerde
başlangıç süresini aday süresine böl ve oranların ortancasını raporla.
Her model için ayrıca tüm koşuların sürelerini, ilk yanıtı, p95 değerini,
tam başarıyı, gizli testleri, araç hatalarını, tekrarları ve kesilen akışları ver.
Doğruluk veya araç güvenilirliği gerilerse değişikliği yayımlama.

## Bekleyen çalışmalar

1. **Uncensored açılış gecikmesi.** Küçük metin görevlerinde yalnızca ilk
   dosya okumasının yolunu ayrı ölç. Düzenleme, doğrulama, görseller, uzun
   bağlam ve kullanıcının açık yol tercihini koru. Son karma denemede ilk
   yanıt hızlandı, ortak başarılı iki görevde toplam hız oranı 1,007 çıktı.
2. **Tekrarlanan başarısız araç çağrıları.** Aynı düzenlemeyi veya testi
   değiştirmeden tekrarlayan turları ölç. Yalnızca açık hata verisi bulunduğunda
   yeni kanıt istemeyi dene. Kullanıcının istediği tekrarları engelleme.
3. **DeepSeek Harness ile toplu işlemler.** Gerçek `run_code` sözleşmesiyle
   bağımsız okumaları grupla. JavaScript çalıştırma hatalarını ve iç araç
   hatalarını ayrı say. Önceki toplama denemesi Uncensored doğruluğunu düşürdü.
4. **Yeni görevlerle doğrulama.** Önceden ayrılan `fresh` ve `longcheck`
   setlerinde 6'şar görev var. Her model ve sürüm için iki tekrar, ters
   sıralı eşleştirme ve aynı süre bütçesiyle toplam 96 koşu planlandı.
   Bu koşular 0.1.5 sonuçlarına dahil edilmedi. Soruları incelemeden önce
   aday sürümü ve puanlama ölçütlerini sabitle.

Model kimliğini, son yanıt denetimini ve gerçek araç sonuçlarını koru.
Hazır yanıt önbelleği kullanma. Tüm yolları topluca değiştirme ve alternatif
JSON biçimini yeniden varsayılan yapma. İkisi de önceki denemelerde görev
başarısını düşürdü. GitHub'a gönderim kullanıcıya ait.
