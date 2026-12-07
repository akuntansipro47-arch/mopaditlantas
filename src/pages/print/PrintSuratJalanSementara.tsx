import { useParams } from 'react-router-dom';
import SuratJalanSementaraPrint from '@/components/print/SuratJalanSementaraPrint';

export default function PrintSuratJalanSementara() {
  const { id } = useParams();

  if (!id) {
    return <div className="p-8 text-center text-red-500">ID WO tidak ditemukan</div>;
  }

  return <SuratJalanSementaraPrint id={id} />;
}
