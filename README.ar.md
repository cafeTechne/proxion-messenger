<div align="center">

# Proxion

يصف هذا المستند إصدار البوابة. يتطلب إصدار المتصفح حساب Solid، ويتلقى الإشعارات أثناء فتح التطبيق. يستطيع المشاركون والتطبيقات المصرح لهم قراءة نص الغرف؛ أما الرسائل المباشرة فهي مشفرة من طرف إلى طرف. راجع [الميزات والتخزين حسب الوضع](docs/CAPABILITIES.md).

**مراسلة خاصة تملكها فعلاً.**

دردشة وصوت وفيديو بتشفير حقيقي من طرف إلى طرف، حيث تعيش محادثاتك في مساحة تخزين تتحكم بها أنت
بدلاً من خوادم شركة ما. مبني على معيار [Solid](https://solidproject.org) المفتوح. بلا رقم هاتف،
وبلا تسجيل، وبلا أي شركة في المنتصف.

**اقرأ هذا بلغتك:** [English](README.md) · [日本語](README.ja.md) · [中文（简体）](README.zh-Hans.md) · [中文（繁體）](README.zh-Hant.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português](README.pt.md) · [Українська](README.uk.md) · [Italiano](README.it.md) · [Polski](README.pl.md) · [Türkçe](README.tr.md) · [Tiếng Việt](README.vi.md) · [Bahasa Indonesia](README.id.md) · العربية

[![CI](https://github.com/cafeTechne/proxion-messenger/actions/workflows/ci.yml/badge.svg)](https://github.com/cafeTechne/proxion-messenger/actions/workflows/ci.yml)
![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)
![Solid Protocol](https://img.shields.io/badge/built%20on-Solid%20Protocol-7c4dff)
![E2E encrypted](https://img.shields.io/badge/encryption-end--to--end-e94560)
![Accessibility](https://img.shields.io/badge/accessibility-keyboard%20%26%20screen%20reader-4ade80)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20PWA-8598ae)

**[جرّب Proxion في متصفحك](https://cafetechne.github.io/proxion-messenger/app/)** بحساب Solid. تحتاج المكالمات إلى شبكتين تسمحان باتصال مباشر، أو إلى مرحّل تضيفه بنفسك. تنتقل الملفات مباشرة بين الأجهزة، وفي الرسائل المباشرة على الويب يمكنك بدلاً من ذلك إرسال ملف يصل إلى 512 ميغابايت عبر حجرتك.

<img src="landing/assets/screenshot-chat.png" alt="Proxion على سطح المكتب: محادثة مشفّرة من طرف إلى طرف، مع الغرف وجهات الاتصال في الشريط الجانبي" width="800">

</div>

<div dir="rtl">

## ما هو Proxion؟

Proxion مراسِل مثل الذي تستخدمه بالفعل، لكن بفارق واحد يغيّر كل شيء: بياناتك ملك لك.

رسائلك وملفاتك وسجل مكالماتك تعيش في **بود Solid** الخاص بك، وهو مساحة تخزين شخصية تتحكم بها،
بدلاً من أن تكون محبوسة داخل تطبيق شركة. اختر مزوّد بود مجانياً، أو أحضر بودك الخاص، أو استضفه
بنفسك، وانتقل متى شئت. تُنشأ هويتك على جهازك، لذا لا يوجد حساب لتسجيله ولا شيء يمكن أن يتسرب.

إنه مراسِل حقيقي للاستخدام اليومي: غرف ورسائل مباشرة، ومكالمات صوتية ومرئية مع مشاركة الشاشة،
وملفات وتفاعلات وردود والمزيد، على Windows وmacOS وLinux والويب.

## احصل على Proxion

**نزّله وافتحه.** لا شيء لإعداده ولا خادم لتشغيله.

- **Windows أو macOS أو Linux:** توجّه إلى [صفحة التثبيت](https://cafetechne.github.io/proxion-messenger/)
  أو [أحدث إصدار](../../releases/latest).
- **macOS مع [Homebrew](https://brew.sh):** `brew install cafeTechne/proxion/proxion`
- **في متصفحك:** يعمل Proxion أيضاً كتطبيق ويب قابل للتثبيت.

بما أن Proxion غير موقّع من Apple أو Microsoft (عن قصد، حتى لا يقف أي حارس بينك وبين برنامجك
الخاص)، يعرض نظامك تنبيهاً لمرة واحدة عند أول فتح له. على Windows اختر *مزيد من المعلومات ثم
التشغيل على أي حال*. وعلى macOS 15 (Sequoia) وما بعده، حاول فتحه مرة واحدة، ثم انتقل إلى
*إعدادات النظام > الخصوصية والأمن* وانقر *فتح على أي حال*؛ وعلى إصدارات macOS الأقدم *انقر بزر
الفأرة الأيمن ثم افتح*. ولا يعرض Linux أي تنبيه.

## ما الذي يمكنك فعله

- **راسِل واتصل.** غرف جماعية ودردشات خاصة فردية، إضافة إلى مكالمات صوتية ومرئية ندّاً لندّ مع
  مشاركة الشاشة.
- **احتفظ بسجلّك.** كل شيء يعيش في بودك، بصيغة مفتوحة، فهو ملك لك: تحتفظ به، وتقرؤه بأدوات أخرى،
  وتأخذه معك.
- **محادثات خاصة فعلاً.** الرسائل المباشرة مشفّرة من طرف إلى طرف، ويمكنك التأكد من أنك تحدّث جهة
  اتصالك حقاً بمقارنة رقم أمان من 30 خانة. والمكالمات يشفّرها WebRTC، ويوقّع كل طرف مفاتيح المكالمة
  بهويته، فلا تستطيع بوابة في المنتصف التنصّت.
- **تواصل مع أي شخص على Solid.** اعثر على أشخاص من منظومة Solid الأوسع وادعُهم، لا مستخدمي
  Proxion وحدهم.
- **استخدمه في أي مكان.** سطح المكتب والمتصفح والهاتف، بقدرة على العمل دون اتصال، وبـ16 لغة
  منها العربية من اليمين إلى اليسار، ومصمَّم للعمل بقارئ الشاشة ولوحة المفاتيح وحدهما.

<p align="center">
  <img src="landing/assets/screenshot-mobile.png" alt="Proxion يعمل على هاتف" width="240">
</p>

## جزء من منظومة Solid

Proxion مواطن Solid صالح، لا حديقة مسوّرة تستخدم Solid في الخفاء فحسب. الغرفة التي تنشئها تُكتب
بصيغة الدردشة المعيارية في Solid، فتستطيع تطبيقات Solid الأخرى قراءتها والانضمام إليها.

<img src="landing/assets/interop-sidebyside.png" alt="الغرفة نفسها معروضة جنباً إلى جنب في Proxion وفي متصفح بيانات SolidOS، بالرسائل نفسها" width="900">

- **افتح غرفة Proxion في [SolidOS](https://solidos.org)** وستجد كل رسالة فيها. يتحقق
  `web/solidos-render.test.js` من ذلك بتشغيل متصفح بيانات SolidOS الحقيقي على pod يعمل فعلاً.
- **اعثر على أشخاص وادعُهم عبر WebID الخاص بهم.** اكتشف الغرف التي يستضيفها شخص ما، أو ضع دعوة
  في صندوق وارد Solid الخاص به يمكن لأي تطبيق Solid قراءتها.
- **شاهد الرسائل والدعوات الجديدة فورياً،** بل وتصلك حتى عندما يكون Proxion مغلقاً.
- **غرفك تبقى بعد أي خادم بعينه.** بنية الغرفة تعيش في بودك، فيمكن إعادة بنائها من بودك وحده.

الغرف المشتركة مفتوحة بحكم التصميم كي تقرأها التطبيقات الأخرى؛ أما الرسائل المباشرة الخاصة
فمشفّرة من طرف إلى طرف وقابلة للقراءة عمداً من المشاركين فيها وحدهم. صيغة البيانات الكاملة موثّقة
في [docs/POD_DATA_MODEL.md](docs/POD_DATA_MODEL.md)، وصورة التوافق تطبيقاً تطبيقاً في
[docs/INTEROP.md](docs/INTEROP.md)، وتدقيق مطلباً مطلباً مقابل مجموعة مواصفات Solid في
[docs/SOLID_COMPLIANCE.md](docs/SOLID_COMPLIANCE.md).

## خاص بحكم التصميم

- **رسائل مباشرة ومكالمات مشفّرة من طرف إلى طرف،** بحيث لا يستطيع أي مُرحِّل أو خادم في المنتصف
  قراءتها.
- **بياناتك في بودك، في العلن.** إنها بيانات موثّقة ومعيارية، لا كتلة مقفلة، فيمكن لأي تطبيق
  تسمح له بقراءتها، ويمكنك المغادرة متى شئت.
- **قابل للتحقق، لا موعود به فقط.** يمكن تتبّع كل تنزيل رجوعاً إلى شيفرة المصدر العلنية هذه،
  وتُشغَّل آلاف الاختبارات الآلية مع كل تغيير.

للتفاصيل، بما فيها نموذج أمان المكالمات ونموذج التهديد وكيفية التحقق من تنزيل، انظر
[docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) و[docs/CALLS.md](docs/CALLS.md) و
[SECURITY.md](SECURITY.md) و[docs/VERIFYING.md](docs/VERIFYING.md).

## المساهمة

Proxion مفتوح المصدر والمساهمات مُرحَّب بها حقاً، من تقارير الأخطاء إلى الشيفرة. ابدأ بـ
[CONTRIBUTING.md](CONTRIBUTING.md). وإن كنت قادماً من مجتمع Solid ووجدت شيئاً لا يتوافق كما
تتوقع، فهذا بالضبط نوع المشكلات التي نودّ سماعها.

## للمطورين ومن يستضيفون ذاتياً

معظم الناس ينبغي أن يكتفوا بالمثبِّت أعلاه. للعبث بـ Proxion أو تشغيل بوابتك الخاصة الدائمة
(مثلاً لتوجيه هاتف إلى سطح مكتبك):

```bash
pip install -e ./proxion-messenger-core[gateway]
cp .env.example .env   # optional pod credentials; leave blank for local-only
python run_gateway.py
# افتح https://127.0.0.1:8080 واقبل الشهادة الموقّعة ذاتياً مرة واحدة
```

ابنِ مثبِّتاً أصلياً:

```bash
pip install pyinstaller
pip install -e ./proxion-messenger-core[gateway]
python build_sidecar.py           # bundle the gateway for your platform
cd tauri-app && cargo tauri build # native installer
```

شغّل الاختبارات:

```bash
pip install -e "./proxion-messenger-core[gateway,test]"
(cd proxion-messenger-core && pytest -m "not integration")   # backend
(cd web && npm ci && npm test)                                # frontend
```

**كيف يترابط كل شيء.** الواجهة الأمامية (في `web/`) تخدمها **بوابة** صغيرة (في
`proxion-messenger-core/`) تحفظ مفاتيحك، وتتحدث إلى بودك، وتتصل مباشرة ببوابات جهات اتصالك. على
سطح المكتب تكون البوابة مضمّنة داخل التطبيق وتبدأ معه، فلا تراها أبداً ولا تثبّت Python. البوابة
موجودة لأن Solid يغطي البيانات والهوية لكن لا يغطي التسليم الحيّ ولا الحضور ولا إعداد المكالمات،
وهو الدور نفسه الذي يؤديه homeserver في Matrix أو خادم SMTP للبريد. التفاصيل في
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) و[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md). وكل الإعدادات موجودة في [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## الترخيص

[AGPL-3.0](LICENSE). حرّ في الاستخدام والاستضافة الذاتية والاشتقاق والمساهمة. إن شغّلت نسخة
معدّلة من Proxion كخدمة للآخرين، فعليك نشر تعديلاتك. هذا هو المقصد: لا أحد يستطيع أن يعيده سيلواً
مغلقاً.

</div>
