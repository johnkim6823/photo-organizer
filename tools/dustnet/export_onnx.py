import pickle, numpy as np, onnx, sys
from onnx import helper as h, TensorProto as T, numpy_helper as nh
from net_def import CH
p=pickle.load(open(sys.argv[1] if len(sys.argv)>1 else 'w.pkl','rb'))
nodes=[]; inits=[]; cnt=[0]
def nm(s): cnt[0]+=1; return f'{s}_{cnt[0]}'
CIN=int(sys.argv[2]) if len(sys.argv)>2 else 3
def conv(x,key,relu=True,k=3):
    w,b=p[key]; W=nh.from_array(np.asarray(w).transpose(3,2,0,1).astype(np.float32),key+'_w'); B=nh.from_array(np.asarray(b).astype(np.float32),key+'_b'); inits.extend([W,B])
    y=nm(key); pad=k//2
    nodes.append(h.make_node('Conv',[x,W.name,B.name],[y],kernel_shape=[k,k],pads=[pad]*4))
    if relu: z=nm(key+'r'); nodes.append(h.make_node('Relu',[y],[z])); return z
    return y
inits.append(nh.from_array(np.array(0.5,np.float32),'half'))
inits.append(nh.from_array(np.array([1,1,2,2],np.float32),'sc2'))
x=nm('in'); nodes.append(h.make_node('Sub',['img','half'],[x])); skips=[]
for i in range(len(CH)):
    if i: y=nm('pool'); nodes.append(h.make_node('MaxPool',[x],[y],kernel_shape=[2,2],strides=[2,2])); x=y
    x=conv(conv(x,f'e{i}a'),f'e{i}b'); skips.append(x)
for i in range(len(CH)-2,-1,-1):
    u=nm('up'); nodes.append(h.make_node('Resize',[x,'','sc2'],[u],mode='nearest',coordinate_transformation_mode='asymmetric',nearest_mode='floor'))
    c=nm('cat'); nodes.append(h.make_node('Concat',[u,skips[i]],[c],axis=1))
    x=conv(conv(c,f'd{i}a'),f'd{i}b')
z=conv(x,'out',False,1); nodes.append(h.make_node('Sigmoid',[z],['prob']))
g=h.make_graph(nodes,'dustnet',[h.make_tensor_value_info('img',T.FLOAT,[1,CIN,'H','W'])],[h.make_tensor_value_info('prob',T.FLOAT,[1,1,'H','W'])],inits)
m=h.make_model(g,opset_imports=[h.make_opsetid('',13)],producer_name='gptool-dustnet'); m.ir_version=8
onnx.checker.check_model(m); onnx.save(m,'dustnet.onnx')
print('params',sum(np.asarray(v).size for t in p.values() for v in t))
