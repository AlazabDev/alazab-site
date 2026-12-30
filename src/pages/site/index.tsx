import { Link, useParams } from "react-router-dom";
import { Helmet } from "react-helmet-async";
import { home, videos } from "./media";
import PageLayout from "@/components/layout/PageLayout";

const sections = [
  { id: "homes", title: "العقارات", description: "استفسر عن العقارات المتاحة للبيع والإيجار.", photo: home.reModernWhite },
  { id: "interiors", title: "التصميم والتشطيب", description: "حلول التصميم الداخلي والتشطيبات للمساحات السكنية.", photo: home.reLivingRoom },
  { id: "management", title: "إدارة وصيانة العقارات", description: "خدمات الصيانة وإدارة احتياجات المباني.", photo: home.reFtBlock },
] as const;

export function SitePage() {
  const { page } = useParams();
  const selected = sections.find(section => section.id === page);
  return (
    <PageLayout title={selected?.title ?? "العزب للعقارات"}>
      <Helmet><title>{selected?.title ?? "العزب للعقارات"} | ALAZAB</title></Helmet>
      <main dir="rtl" className="container mx-auto px-4 py-12">
        <nav className="flex flex-wrap gap-4 mb-8" aria-label="القسم العقاري">
          <Link to="/real-estate">العقارات الرئيسية</Link>
          {sections.map(section => <Link key={section.id} to={`/real-estate/${section.id}`}>{section.title}</Link>)}
          <Link to="/contact">تواصل معنا</Link>
        </nav>
        {page && !selected ? <p>الصفحة غير موجودة. <Link to="/real-estate">العودة للقسم العقاري</Link></p> : selected ? (
          <section className="grid gap-8 md:grid-cols-2">
            <img src={selected.photo.src} alt="صورة توضيحية" className="w-full rounded-xl object-cover" />
            <div><h1 className="text-3xl font-bold mb-4">{selected.title}</h1><p>{selected.description}</p>
              {selected.id === "homes" && <p className="mt-4">لا توجد إعلانات عقارية موثقة متاحة للعرض حاليًا.</p>}
              <Link className="inline-block mt-6 rounded-lg bg-[#030957] px-6 py-3 text-white" to={selected.id === "interiors" ? "/services/luxury-finishing" : selected.id === "management" ? "/maintenance-request" : "/contact"}>اطلب الخدمة</Link>
            </div>
          </section>
        ) : (
          <>
            <section className="relative overflow-hidden rounded-xl bg-[#030957] text-white">
              <video className="w-full max-h-[480px] object-cover opacity-60" src={videos.agentHome.src} poster={videos.agentHome.poster} autoPlay muted loop playsInline aria-hidden="true" />
              <div className="absolute inset-0 flex flex-col justify-center p-8"><h1 className="text-4xl font-bold">العزب للعقارات</h1><p className="mt-3">العقارات والتشطيبات والصيانة</p></div>
            </section>
            <div className="grid gap-6 mt-8 md:grid-cols-3">{sections.map(section => <Link key={section.id} to={`/real-estate/${section.id}`} className="overflow-hidden rounded-xl border bg-card"><img src={section.photo.src} alt="صورة توضيحية" loading="lazy" className="h-56 w-full object-cover" /><div className="p-5"><h2 className="text-xl font-bold">{section.title}</h2><p className="mt-2">{section.description}</p></div></Link>)}</div>
            <p className="mt-4 text-sm text-muted-foreground">الصور والفيديو لأغراض توضيحية وليست إعلانات لعقارات متاحة.</p>
          </>
        )}
      </main>
    </PageLayout>
  );
}
