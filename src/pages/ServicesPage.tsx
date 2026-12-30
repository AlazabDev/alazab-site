
import React from 'react';
import PageLayout from "../components/layout/PageLayout";
import { Link } from 'react-router-dom';
import Services from "../components/Services";

const ServicesPage: React.FC = () => {
  return (
    <PageLayout title="خدماتنا">
      <Services />
      <div className="container mx-auto px-4 py-8"><Link to="/real-estate" className="inline-block rounded-lg bg-[#030957] px-6 py-3 text-white">العزب للعقارات</Link></div>
    </PageLayout>
  );
};

export default ServicesPage;
