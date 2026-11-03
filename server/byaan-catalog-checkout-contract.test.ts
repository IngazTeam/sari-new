import {describe,it,expect} from 'vitest';
import {readByaanCheckoutQuote} from './integrations/byaan-checkout-contract';
describe('typed Byaan invitations',()=>{
 const product=()=>({success:true,kind:'catalog_checkout_invitation',target_type:'product',target_id:'21',selection_id:null,requires_selection:false,selections:[],
 available:true,currency:'SAR',amount_minor:100,tax_minor:0,checkout_url:'https://synthetic.example.com/products/local',quoted_at:new Date().toISOString(),
 schedule:{date:null,time:null,timezone:'Asia/Riyadh'},price_guaranteed:false,payment_status:'not_created',enrollment_status:'not_created'});
 const input={courseId:'21',targetType:'product' as const};
 it('normalizes a typed receipt without losing its authoritative identity',()=>{
 const result=readByaanCheckoutQuote(product(),input,'synthetic.example.com');expect(result.target_type).toBe('product');expect(result.course_id).toBe('21');
 expect(readByaanCheckoutQuote(result,input,'synthetic.example.com')).toEqual(result);
 });
 it.each([{target_type:'program'},{target_id:'22'},{checkout_url:'https://evil.example.com/products/local'},
 {checkout_url:'https://synthetic.example.com/courses/local/checkout'},{checkout_url:'https://synthetic.example.com/products/local?batch=1'},
 {payment_status:'paid'},{selection_id:'1'},{requires_selection:true},{amount_minor:-1}])('rejects changed identity or authority %#',patch=>{
 expect(()=>readByaanCheckoutQuote({...product(),...patch},input,'synthetic.example.com')).toThrow();
 });
 it('rejects typed payloads for legacy course callers',()=>expect(()=>readByaanCheckoutQuote(product(),{courseId:'21'},'synthetic.example.com')).toThrow());
});
